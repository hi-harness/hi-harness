import Foundation
import CryptoKit

// A device has one active account/PA at a time. Only its authenticated session chooses ownership.
@MainActor final class DesktopCollector {
    private enum Activation: Codable {
        case signedOut
        case active(owner: String, since: Double)
    }
    private struct Current {
        let config: CollectorConfig
        let queue: CollectorQueue
        let subscriptions: NotificationSubscriptions
    }
    private let config: CollectorConfig
    private let accounts: DesktopAccounts
    private var binding: Task<Void, Never>?
    private var task: Task<Void, Never>?
    private var revision: String?
    private var current: Current?
    private var changingSubscriptions = false
    private var phase = "paused"
    private var directory: URL { URL(fileURLWithPath: config.queuePath).deletingLastPathComponent() }
    private var activationFile: URL { directory.appendingPathComponent("active-account.json") }
    var selectedApplications: Int { current?.subscriptions.enabledSince.count ?? 0 }

    init(config: CollectorConfig, accounts: DesktopAccounts) {
        self.config = config; self.accounts = accounts
    }

    // The setup window also changes login identity, but must never start collection.
    static func endInterval(_ config: CollectorConfig) throws {
        try save(.signedOut, directory: URL(fileURLWithPath: config.queuePath).deletingLastPathComponent())
    }

    @discardableResult func refresh(newSelection: Bool = false) -> Task<Void, Never>? {
        let version = accounts.identity.revision
        guard revision != version else { return binding }
        revision = version
        let changedAt = Date().timeIntervalSinceReferenceDate
        let previousBinding = binding, previous = task
        previousBinding?.cancel(); previous?.cancel()
        current = nil; phase = "starting"
        let credential: DesktopCredential?
        do {
            credential = try accounts.identity.current()
            // End the old interval before any await: a failed new binding must never revive it.
            // Startup and token rotation keep the existing interval for same-owner recovery.
            if credential == nil || newSelection { try Self.endInterval(config) }
            if credential == nil { phase = "paused" }
        } catch { failed(error); return nil }
        binding = Task {
            await previousBinding?.value
            await previous?.value
            guard !Task.isCancelled, accounts.identity.revision == version, let credential else { return }
            do {
                let session = try await accounts.request("/v1/auth/session", credential: credential)
                try Task.checkCancellation()
                guard accounts.identity.revision == version else { return }
                guard let view = session as? [String: Any],
                      let account = view["account"] as? [String: Any],
                      let tenantId = account["tenantId"] as? String,
                      let accountId = account["accountId"] as? String,
                      let agent = view["agent"] as? [String: Any],
                      let agentId = agent["agentId"] as? String, agentId == credential.agentId else { throw BridgeError(code: "invalid_response") }
                let key = try JSONSerialization.data(withJSONObject: [config.url, tenantId, accountId, agentId, config.connectionId, config.deviceId])
                let owner = SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
                // The configured local account already has a durable queue; retain that exact path.
                let legacy = config.portableCollectorRoot == nil && (accountId == "local-user" || (credential.local && !accountId.hasPrefix("guest-"))) && agentId == (config.agentId ?? "default")
                let root = config.portableCollectorRoot.map { URL(fileURLWithPath: $0) } ?? directory
                let path = legacy ? directory : root.appendingPathComponent("accounts/" + owner)
                let selected = CollectorConfig(url: config.url, token: credential.token, connectionId: config.connectionId, deviceId: config.deviceId,
                    queuePath: legacy ? config.queuePath : path.appendingPathComponent("queue.sqlite").path,
                    statusPath: legacy ? config.statusPath : path.appendingPathComponent("status.json").path,
                    controlPath: config.controlPath, verification: config.verification, agentId: agentId)
                let queue = try CollectorQueue(path: selected.queuePath, startTime: changedAt, identity: [config.connectionId, config.deviceId].joined(separator: "\n"))
                let activation = try load()
                let since: Double
                if case .active(let savedOwner, let savedSince) = activation, savedOwner == owner {
                    since = savedSince
                } else if activation == nil && legacy {
                    since = try queue.cursor().0
                } else {
                    since = changedAt
                }
                // Persist before advancing the cursor; a restart can safely reapply the same boundary.
                try Self.save(.active(owner: owner, since: since), directory: directory)
                try queue.advance(to: since)
                let subscriptions = try NotificationSubscriptions(directory: path)
                let selectedSource = Current(config: selected, queue: queue, subscriptions: subscriptions)
                current = selectedSource
                start(selectedSource, version: version)
            } catch {
                guard !Task.isCancelled, accounts.identity.revision == version else { return }
                failed(error)
            }
        }
        return binding
    }

    func status() -> [String: Any] {
        if let current, let data = try? Data(contentsOf: URL(fileURLWithPath: current.config.statusPath)),
           let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { return value }
        return ["state": phase, "timestamp": ISO8601DateFormatter().string(from: Date()), "captured": 0, "uploaded": 0]
    }
    func subscriptions() async throws -> [String: Any] {
        let version = accounts.identity.revision
        await binding?.value
        guard version == accounts.identity.revision else { throw BridgeError(code: "identity_changed") }
        guard let current else { throw BridgeError(code: "service_unavailable") }
        return current.subscriptions.view()
    }
    func addApplication(_ url: URL) async throws -> [String: Any] {
        try await updateSubscriptions { try $0.add(url) }
    }
    func removeApplication(_ appId: String) async throws -> [String: Any] {
        try await updateSubscriptions { try $0.remove(appId) }
    }
    func setSubscription(appId: String, enabled: Bool) async throws -> [String: Any] {
        try await updateSubscriptions { try $0.set(appId, enabled: enabled) }
    }
    private func updateSubscriptions(_ update: (NotificationSubscriptions) throws -> Void) async throws -> [String: Any] {
        guard !changingSubscriptions else { throw BridgeError(code: "conflict") }
        changingSubscriptions = true; defer { changingSubscriptions = false }
        let version = accounts.identity.revision
        await binding?.value
        guard version == accounts.identity.revision else { throw BridgeError(code: "identity_changed") }
        guard let current else { throw BridgeError(code: "service_unavailable") }
        // Finish the old upload task before acknowledging a changed source selection.
        task?.cancel(); await task?.value
        guard version == accounts.identity.revision, self.current != nil else { throw BridgeError(code: "identity_changed") }
        defer { start(current, version: version) }
        try update(current.subscriptions)
        try current.queue.retainSubscriptions(current.subscriptions)
        return current.subscriptions.view()
    }
    func cancel() { binding?.cancel(); task?.cancel(); current = nil; phase = "paused" }
    func stop() async { cancel(); await binding?.value; await task?.value }

    private func start(_ selected: Current, version: String) {
        task = Task {
            do { try await CollectorApp.collect(selected.config, queue: selected.queue, subscriptions: selected.subscriptions) }
            catch {
                guard !Task.isCancelled, accounts.identity.revision == version else { return }
                failed(error)
            }
        }
    }

    private func failed(_ error: Error) {
        current = nil; revision = nil
        phase = (error as? BridgeError)?.code ?? (error as? CollectorError)?.rawValue ?? "unavailable"
        if phase == "unauthenticated" {
            do { try Self.endInterval(config) }
            catch { phase = "storageFailure" }
        }
    }
    private func load() throws -> Activation? {
        do { return try JSONDecoder().decode(Activation.self, from: Data(contentsOf: activationFile)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
    }
    private static func save(_ value: Activation, directory: URL) throws {
        let activationFile = directory.appendingPathComponent("active-account.json")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(value).write(to: activationFile, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: activationFile.path)
    }
}
