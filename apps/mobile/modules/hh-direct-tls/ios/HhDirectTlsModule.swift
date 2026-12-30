import CommonCrypto
import ExpoModulesCore
import Foundation
import Security

private let kRedirectStatuses: Set<Int> = [301, 302, 303, 307, 308]

/// Minimal ASN.1 DER reader that extracts the raw SubjectPublicKeyInfo TLV from
/// an X.509 certificate so RSA, ECDSA, and Ed25519 keys all hash identically to Node's
/// `cert.publicKey.export({ format: 'der', type: 'spki' })`.
private func extractSpkiDer(from certDer: Data) -> Data? {
  let bytes = [UInt8](certDer)

  func readTlv(at offset: Int) -> (tag: UInt8, headerLen: Int, valueLen: Int, end: Int)? {
    guard offset < bytes.count else { return nil }
    let tag = bytes[offset]
    var cursor = offset + 1
    guard cursor < bytes.count else { return nil }
    let firstLen = bytes[cursor]
    cursor += 1
    let valueLen: Int
    if firstLen & 0x80 == 0 {
      valueLen = Int(firstLen)
    } else {
      let octets = Int(firstLen & 0x7F)
      guard octets >= 1 && octets <= 4 && cursor + octets <= bytes.count else { return nil }
      var parsed = 0
      for i in 0..<octets {
        parsed = (parsed << 8) | Int(bytes[cursor + i])
      }
      cursor += octets
      valueLen = parsed
    }
    let end = cursor + valueLen
    guard end <= bytes.count else { return nil }
    return (tag, cursor - offset, valueLen, end)
  }

  // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue }
  guard let certSeq = readTlv(at: 0), certSeq.tag == 0x30 else { return nil }
  let tbsStart = certSeq.headerLen
  guard let tbsSeq = readTlv(at: tbsStart), tbsSeq.tag == 0x30 else { return nil }

  var cursor = tbsStart + tbsSeq.headerLen
  let tbsEnd = tbsSeq.end

  // Optional [0] EXPLICIT version
  if cursor < tbsEnd && bytes[cursor] == 0xA0 {
    guard let versionTlv = readTlv(at: cursor) else { return nil }
    cursor = versionTlv.end
  }

  // Skip serialNumber, signature, issuer, validity, subject (5 fields)
  for _ in 0..<5 {
    guard let field = readTlv(at: cursor), field.end <= tbsEnd else { return nil }
    cursor = field.end
  }

  // Next element is SubjectPublicKeyInfo (SEQUENCE)
  guard let spkiTlv = readTlv(at: cursor), spkiTlv.tag == 0x30, spkiTlv.end <= tbsEnd else {
    return nil
  }
  return certDer.subdata(in: cursor..<spkiTlv.end)
}

private func sha256Base64Url(_ data: Data) -> String {
  var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
  data.withUnsafeBytes { raw in
    _ = CC_SHA256(raw.baseAddress, CC_LONG(data.count), &digest)
  }
  return Data(digest)
    .base64EncodedString()
    .replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
}

private func constantTimeEqual(_ a: String, _ b: String) -> Bool {
  let ab = Array(a.utf8)
  let bb = Array(b.utf8)
  guard ab.count == bb.count else { return false }
  var diff: UInt8 = 0
  for i in 0..<ab.count {
    diff |= ab[i] ^ bb[i]
  }
  return diff == 0
}

private final class TrustContextSession: NSObject, URLSessionTaskDelegate, URLSessionWebSocketDelegate {
  let trustMode: String
  let pinnedFingerprint: String?
  private(set) var session: URLSession!
  private weak var owner: HhDirectTlsModule?

  init(trustMode: String, pinnedFingerprint: String?, owner: HhDirectTlsModule) {
    self.trustMode = trustMode
    self.pinnedFingerprint = pinnedFingerprint
    self.owner = owner
    super.init()
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = 30
    config.timeoutIntervalForResource = 300
    self.session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  private let lock = NSLock()
  private var tlsFailureMessages: [Int: String] = [:]

  private func recordTlsFailure(taskIdentifier: Int, message: String) {
    lock.lock()
    tlsFailureMessages[taskIdentifier] = message
    lock.unlock()
  }

  func consumeTlsFailure(taskIdentifier: Int) -> String? {
    lock.lock()
    defer { lock.unlock() }
    return tlsFailureMessages.removeValue(forKey: taskIdentifier)
  }

  func invalidate() {
    session.invalidateAndCancel()
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    // Strictly never follow redirects automatically.
    completionHandler(nil)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    handleTrustChallenge(challenge, taskIdentifier: task.taskIdentifier, completionHandler: completionHandler)
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    handleTrustChallenge(challenge, taskIdentifier: nil, completionHandler: completionHandler)
  }

  private func handleTrustChallenge(
    _ challenge: URLAuthenticationChallenge,
    taskIdentifier: Int?,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let space = challenge.protectionSpace
    guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
          let serverTrust = space.serverTrust else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }

    if trustMode == "ca" {
      completionHandler(.performDefaultHandling, nil)
      return
    }

    guard trustMode == "pin", let expectedPin = pinnedFingerprint, expectedPin.count == 43 else {
      if let tid = taskIdentifier { recordTlsFailure(taskIdentifier: tid, message: "Invalid SPKI pin configuration") }
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }

    guard let chain = SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate],
          let leaf = chain.first else {
      if let tid = taskIdentifier { recordTlsFailure(taskIdentifier: tid, message: "Missing server TLS certificate") }
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }

    let leafDer = SecCertificateCopyData(leaf) as Data
    guard let spkiDer = extractSpkiDer(from: leafDer) else {
      if let tid = taskIdentifier { recordTlsFailure(taskIdentifier: tid, message: "Unable to parse certificate SPKI") }
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }

    let actualPin = sha256Base64Url(spkiDer)
    guard constantTimeEqual(actualPin, expectedPin) else {
      if let tid = taskIdentifier { recordTlsFailure(taskIdentifier: tid, message: "SPKI public key fingerprint mismatch") }
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }

    let normalizedHost = space.host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    let policy = SecPolicyCreateSSL(true, normalizedHost as CFString)
    let policyOk = SecTrustSetPolicies(serverTrust, policy) == errSecSuccess
    let anchorOk = SecTrustSetAnchorCertificates(serverTrust, [leaf] as CFArray) == errSecSuccess
    let anchorOnlyOk = SecTrustSetAnchorCertificatesOnly(serverTrust, true) == errSecSuccess
    var cfError: CFError?
    let evaluated = policyOk && anchorOk && anchorOnlyOk && SecTrustEvaluateWithError(serverTrust, &cfError)

    if evaluated {
      completionHandler(.useCredential, URLCredential(trust: serverTrust))
    } else {
      if let tid = taskIdentifier {
        recordTlsFailure(taskIdentifier: tid, message: "TLS certificate hostname or validity check failed")
      }
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocolName: String?
  ) {
    owner?.handleSocketDidOpen(task: webSocketTask)
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    owner?.handleSocketDidClose(task: webSocketTask, code: closeCode.rawValue, reason: reasonText)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let wsTask = task as? URLSessionWebSocketTask {
      if let error {
        owner?.handleSocketDidFail(task: wsTask, error: error)
      } else {
        owner?.handleSocketDidClose(task: wsTask, code: 1000, reason: "")
      }
    }
  }
}

public final class HhDirectTlsModule: Module {
  private let lock = NSLock()
  private var trustSessions: [String: TrustContextSession] = [:]
  private var activeRequests: [String: URLSessionTask] = [:]
  private var activeSockets: [String: URLSessionWebSocketTask] = [:]
  // Different trust sessions can issue the same numeric task identifier.
  private var socketIdsByTask: [ObjectIdentifier: String] = [:]

  private func getOrCreateTrustSession(trustMode: String, pinnedFingerprint: String?) throws -> TrustContextSession {
    if trustMode == "pin" {
      guard let pin = pinnedFingerprint, pin.count == 43 else {
        throw NSError(domain: "HhDirectTls", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid SPKI fingerprint"])
      }
    } else if trustMode == "ca" {
      if pinnedFingerprint != nil {
        throw NSError(domain: "HhDirectTls", code: 2, userInfo: [NSLocalizedDescriptionKey: "CA mode forbids pinnedFingerprint"])
      }
    } else {
      throw NSError(domain: "HhDirectTls", code: 3, userInfo: [NSLocalizedDescriptionKey: "Unsupported trustMode"])
    }

    let cacheKey = "\(trustMode)::\(pinnedFingerprint ?? "")"
    lock.lock()
    defer { lock.unlock() }
    if let existing = trustSessions[cacheKey] {
      return existing
    }
    let created = TrustContextSession(trustMode: trustMode, pinnedFingerprint: pinnedFingerprint, owner: self)
    trustSessions[cacheKey] = created
    return created
  }

  fileprivate func handleSocketDidOpen(task: URLSessionWebSocketTask) {
    guard let socketId = lookupSocketId(for: task) else { return }
    sendEvent("onSocketOpen", ["socketId": socketId])
    receiveNext(socketId: socketId, task: task)
  }

  fileprivate func handleSocketDidClose(task: URLSessionWebSocketTask, code: Int, reason: String) {
    guard let socketId = removeSocket(task: task) else { return }
    sendEvent("onSocketClose", ["socketId": socketId, "code": code, "reason": reason])
  }

  fileprivate func handleSocketDidFail(task: URLSessionWebSocketTask, error: Error) {
    guard let socketId = removeSocket(task: task) else { return }
    sendEvent("onSocketError", [
      "socketId": socketId,
      "message": error.localizedDescription,
    ])
    sendEvent("onSocketClose", [
      "socketId": socketId,
      "code": 1006,
      "reason": error.localizedDescription,
    ])
  }

  private func lookupSocketId(for task: URLSessionWebSocketTask) -> String? {
    lock.lock()
    defer { lock.unlock() }
    return socketIdsByTask[ObjectIdentifier(task)]
  }

  private func removeSocket(task: URLSessionWebSocketTask) -> String? {
    lock.lock()
    defer { lock.unlock() }
    guard let socketId = socketIdsByTask.removeValue(forKey: ObjectIdentifier(task)) else { return nil }
    activeSockets.removeValue(forKey: socketId)
    return socketId
  }

  private func receiveNext(socketId: String, task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        guard self.lookupSocketId(for: task) == socketId else { return }
        switch message {
        case .string(let text):
          self.sendEvent("onSocketMessage", ["socketId": socketId, "data": text])
        case .data(let data):
          if let text = String(data: data, encoding: .utf8) {
            self.sendEvent("onSocketMessage", ["socketId": socketId, "data": text])
          }
        @unknown default:
          break
        }
        if self.lookupSocketId(for: task) != nil {
          self.receiveNext(socketId: socketId, task: task)
        }
      case .failure(let error):
        if self.removeSocket(task: task) != nil {
          self.sendEvent("onSocketError", [
            "socketId": socketId,
            "message": error.localizedDescription,
          ])
          self.sendEvent("onSocketClose", [
            "socketId": socketId,
            "code": 1006,
            "reason": error.localizedDescription,
          ])
        }
      }
    }
  }

  public func definition() -> ModuleDefinition {
    Name("HhDirectTls")

    Events("onSocketOpen", "onSocketMessage", "onSocketError", "onSocketClose")

    AsyncFunction("request") { (options: [String: Any], promise: Promise) in
      guard let requestId = options["requestId"] as? String,
            let urlString = options["url"] as? String,
            let url = URL(string: urlString),
            let method = options["method"] as? String,
            let trustMode = options["trustMode"] as? String else {
        promise.reject("invalid_request", "Missing required request options")
        return
      }

      let allowLoopbackHttp = (options["allowInsecureLoopbackHttp"] as? Bool) ?? false
      let hostLower = (url.host ?? "").lowercased()
      let isLoopback = hostLower == "127.0.0.1" || hostLower == "::1" || hostLower == "localhost"
      if url.scheme?.lowercased() != "https" && !(allowLoopbackHttp && url.scheme?.lowercased() == "http" && isLoopback) {
        promise.reject("insecure_scheme", "HTTPS is required for direct requests")
        return
      }

      let pinnedFingerprint = options["pinnedFingerprint"] as? String
      let timeoutMs = (options["timeoutMs"] as? NSNumber)?.doubleValue ?? 15000
      let responseType = (options["responseType"] as? String) ?? "text"
      let saveToFileUri = options["saveToFileUri"] as? String

      let trustSession: TrustContextSession
      do {
        trustSession = try self.getOrCreateTrustSession(
          trustMode: trustMode,
          pinnedFingerprint: pinnedFingerprint
        )
      } catch {
        promise.reject("tls_config_error", error.localizedDescription)
        return
      }

      var req = URLRequest(url: url)
      req.httpMethod = method.uppercased()
      req.timeoutInterval = max(1.0, timeoutMs / 1000.0)

      if let headers = options["headers"] as? [String: String] {
        for (k, v) in headers {
          req.setValue(v, forHTTPHeaderField: k)
        }
      }

      if let bodyFileUri = options["bodyFileUri"] as? String {
        let fileUrl = bodyFileUri.hasPrefix("file://")
          ? URL(string: bodyFileUri)
          : URL(fileURLWithPath: bodyFileUri)
        guard let resolvedFileUrl = fileUrl, let fileData = try? Data(contentsOf: resolvedFileUrl) else {
          promise.reject("file_read_error", "Could not read upload file")
          return
        }
        req.httpBody = fileData
      } else if let bodyBase64 = options["bodyBase64"] as? String {
        guard let decoded = Data(base64Encoded: bodyBase64) else {
          promise.reject("invalid_body", "Invalid base64 request body")
          return
        }
        req.httpBody = decoded
      } else if let bodyText = options["bodyText"] as? String {
        req.httpBody = bodyText.data(using: .utf8)
      }

      var createdTask: URLSessionDataTask!
      createdTask = trustSession.session.dataTask(with: req) { [weak self] data, response, error in
        self?.lock.lock()
        self?.activeRequests.removeValue(forKey: requestId)
        self?.lock.unlock()

        let tlsFailure = trustSession.consumeTlsFailure(taskIdentifier: createdTask.taskIdentifier)

        if let error = error as NSError? {
          if let tlsFailure {
            promise.reject("tls_verification_failed", tlsFailure)
          } else if trustMode == "ca", error.domain == NSURLErrorDomain,
                    error.code == NSURLErrorServerCertificateHasUnknownRoot ||
                    error.code == NSURLErrorServerCertificateUntrusted {
            promise.reject("tls_untrusted_issuer", "iOS does not trust the server certificate")
          } else if error.code == NSURLErrorCancelled {
            promise.reject("aborted", "Request aborted")
          } else {
            promise.reject("network_error", error.localizedDescription)
          }
          return
        }

        guard let http = response as? HTTPURLResponse else {
          promise.reject("network_error", "Missing HTTP response")
          return
        }

        if kRedirectStatuses.contains(http.statusCode) {
          promise.reject("redirect_blocked", "HTTP redirects are not allowed for authenticated requests")
          return
        }

        var responseHeaders: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
          if let ks = k as? String, let vs = v as? String {
            responseHeaders[ks.lowercased()] = vs
          }
        }

        let payload = data ?? Data()
        if let targetPath = saveToFileUri {
          let destUrl = targetPath.hasPrefix("file://")
            ? URL(string: targetPath)
            : URL(fileURLWithPath: targetPath)
          guard let resolvedDest = destUrl else {
            promise.reject("file_write_error", "Invalid saveToFileUri")
            return
          }
          do {
            try FileManager.default.createDirectory(
              at: resolvedDest.deletingLastPathComponent(),
              withIntermediateDirectories: true
            )
            try payload.write(to: resolvedDest, options: .atomic)
            promise.resolve([
              "status": http.statusCode,
              "headers": responseHeaders,
              "savedFileUri": resolvedDest.absoluteString,
            ])
          } catch {
            promise.reject("file_write_error", error.localizedDescription)
          }
          return
        }

        if responseType == "base64" {
          promise.resolve([
            "status": http.statusCode,
            "headers": responseHeaders,
            "bodyBase64": payload.base64EncodedString(),
          ])
        } else {
          promise.resolve([
            "status": http.statusCode,
            "headers": responseHeaders,
            "bodyText": String(data: payload, encoding: .utf8) ?? "",
          ])
        }
      }

      self.lock.lock()
      self.activeRequests[requestId] = createdTask
      self.lock.unlock()
      createdTask.resume()
    }

    Function("cancelRequest") { (requestId: String) in
      self.lock.lock()
      let task = self.activeRequests.removeValue(forKey: requestId)
      self.lock.unlock()
      task?.cancel()
    }

    AsyncFunction("openSocket") { (options: [String: Any], promise: Promise) in
      guard let socketId = options["socketId"] as? String,
            let urlString = options["url"] as? String,
            let url = URL(string: urlString),
            let trustMode = options["trustMode"] as? String else {
        promise.reject("invalid_request", "Missing WebSocket options")
        return
      }

      let allowLoopbackWs = (options["allowInsecureLoopbackHttp"] as? Bool) ?? false
      let hostLower = (url.host ?? "").lowercased()
      let isLoopback = hostLower == "127.0.0.1" || hostLower == "::1" || hostLower == "localhost"
      if url.scheme?.lowercased() != "wss" && !(allowLoopbackWs && url.scheme?.lowercased() == "ws" && isLoopback) {
        promise.reject("insecure_scheme", "WSS is required for direct sync")
        return
      }

      let pinnedFingerprint = options["pinnedFingerprint"] as? String
      let trustSession: TrustContextSession
      do {
        trustSession = try self.getOrCreateTrustSession(
          trustMode: trustMode,
          pinnedFingerprint: pinnedFingerprint
        )
      } catch {
        promise.reject("tls_config_error", error.localizedDescription)
        return
      }

      var req = URLRequest(url: url)
      if let headers = options["headers"] as? [String: String] {
        for (k, v) in headers {
          req.setValue(v, forHTTPHeaderField: k)
        }
      }

      let task = trustSession.session.webSocketTask(with: req)
      self.lock.lock()
      let previous = self.activeSockets.removeValue(forKey: socketId)
      if let prev = previous {
        self.socketIdsByTask.removeValue(forKey: ObjectIdentifier(prev))
      }
      self.activeSockets[socketId] = task
      self.socketIdsByTask[ObjectIdentifier(task)] = socketId
      self.lock.unlock()
      previous?.cancel(with: .normalClosure, reason: nil)

      task.resume()
      promise.resolve(true)
    }

    AsyncFunction("sendSocket") { (socketId: String, text: String, promise: Promise) in
      self.lock.lock()
      let task = self.activeSockets[socketId]
      self.lock.unlock()
      guard let socket = task else {
        promise.reject("socket_closed", "WebSocket is not open")
        return
      }
      socket.send(.string(text)) { error in
        if let error {
          promise.reject("socket_send_failed", error.localizedDescription)
        } else {
          promise.resolve(true)
        }
      }
    }

    Function("closeSocket") { (socketId: String, code: Int?, reason: String?) in
      self.lock.lock()
      let task = self.activeSockets.removeValue(forKey: socketId)
      if let t = task {
        self.socketIdsByTask.removeValue(forKey: ObjectIdentifier(t))
      }
      self.lock.unlock()
      let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code ?? 1000) ?? .normalClosure
      task?.cancel(with: closeCode, reason: reason?.data(using: .utf8))
    }

    Function("clearTrustSessions") {
      self.lock.lock()
      let reqs = self.activeRequests
      let socks = self.activeSockets
      let sessions = self.trustSessions
      self.activeRequests.removeAll()
      self.activeSockets.removeAll()
      self.socketIdsByTask.removeAll()
      self.trustSessions.removeAll()
      self.lock.unlock()

      reqs.values.forEach { $0.cancel() }
      socks.values.forEach { $0.cancel(with: .normalClosure, reason: nil) }
      sessions.values.forEach { $0.invalidate() }
    }

    OnDestroy {
      self.lock.lock()
      let sessions = self.trustSessions
      self.activeRequests.removeAll()
      self.activeSockets.removeAll()
      self.socketIdsByTask.removeAll()
      self.trustSessions.removeAll()
      self.lock.unlock()
      sessions.values.forEach { $0.invalidate() }
    }
  }
}
