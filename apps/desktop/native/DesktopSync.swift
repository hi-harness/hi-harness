import Foundation

final class LocalTransport: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    lazy var session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

// One scoped connection per WebView. JS owns replay cursors; credentials never cross the bridge.
@MainActor final class DesktopSync {
    private let session: URLSession
    private var id: String?
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    init(session: URLSession) { self.session = session }

    func open(id: String, url: URL, token: String, agentId: String?, cursor: String?, emit: @escaping ([String: Any]) async throws -> Void) {
        close()
        self.id = id
        let current = session.webSocketTask(with: url)
        current.maximumMessageSize = 16 * 1024 * 1024
        socket = current
        current.resume()
        reader = Task { [weak self] in
            do {
                var auth: [String: Any] = ["type": "auth", "token": token, "mode": "invalidate"]
                if let agentId { auth["agentId"] = agentId }
                if let cursor { auth["cursor"] = cursor }
                let data = try JSONSerialization.data(withJSONObject: auth)
                try await current.send(.string(String(decoding: data, as: UTF8.self)))
                while !Task.isCancelled {
                    let message = try await current.receive()
                    guard self?.id == id, !Task.isCancelled else { return }
                    let bytes: Data
                    switch message {
                    case .string(let text): bytes = Data(text.utf8)
                    case .data(let data): bytes = data
                    @unknown default: throw URLError(.cannotParseResponse)
                    }
                    let event = try JSONSerialization.jsonObject(with: bytes)
                    try await emit(["id": id, "type": "message", "event": event])
                }
            } catch {
                guard self?.id == id, !Task.isCancelled else { return }
                // No transport error details, URLs or credentials are exposed to the page.
                try? await emit(["id": id, "type": "close"])
                self?.close(id: id)
            }
        }
    }
    func ping(id: String) async throws {
        guard self.id == id, let socket else { return }
        try await socket.send(.string("{\"type\":\"ping\"}"))
    }
    func close(id: String? = nil) {
        if let id, self.id != id { return }
        self.id = nil
        reader?.cancel(); reader = nil
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
    }
}
