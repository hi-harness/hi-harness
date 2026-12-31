import CryptoKit
import Foundation

enum MarketAppLink {
    // Forward inert text only. The renderer validates the query before showing confirmation.
    static func route(_ value: URL, scheme: String?) -> String? {
        guard let scheme, var link = URLComponents(url: value, resolvingAgainstBaseURL: false),
              link.scheme?.lowercased() == scheme, link.host == "market",
              link.user == nil, link.password == nil, link.port == nil, link.fragment == nil,
              link.percentEncodedPath == "/import" || link.percentEncodedPath == "/open" else { return nil }
        link.scheme = "hiharness"
        return link.string
    }

    static func source(_ value: String) -> URL? {
        guard let url = URL(string: value), let host = url.host?.lowercased(), !host.isEmpty,
              url.user == nil, url.password == nil, url.fragment == nil,
              url.scheme == "https" ||
                (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host))
        else { return nil }
        return url
    }

    // Standalone WebViews have no public connect-src. Keep registry reads separate
    // from authenticated Runtime requests and reject redirects before following them.
    static func read(_ input: [String: Any]) async throws -> String {
        guard let raw = input["url"] as? String, let url = source(raw) else {
            throw BridgeError(code: "invalid_request")
        }
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForResource = 30
        let session = URLSession(configuration: config, delegate: LocalTransport(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw BridgeError(code: "unavailable")
        }
        var data = Data()
        for try await byte in bytes {
            guard data.count < PetFileLimits.archiveBytes else { throw BridgeError(code: "too_large") }
            data.append(byte)
        }
        if let expected = input["sha256"] as? String,
           SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() != expected {
            throw BridgeError(code: "integrity_mismatch")
        }
        return data.base64EncodedString()
    }
}
