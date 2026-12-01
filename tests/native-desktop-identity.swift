import Foundation

struct CollectorConfig {
    let url: String
    let token: String
    let agentId: String?
    let queuePath: String
}
struct BridgeError: Error { let code: String }

@main struct IdentityCheck {
    @MainActor static func main() throws {
        let serviceURL = "http://127.0.0.1:1/identity-fixture-" + UUID().uuidString
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("hh-identity-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let descriptor = RuntimeConnection(url: serviceURL, token: "account-a", agentId: "default")
        var otherAccount = RuntimeConnection(url: serviceURL, token: "account-b", agentId: "default")
        let firstConnection = descriptor.directories(in: directory)
        let second = otherAccount.directories(in: directory)
        precondition(firstConnection.endpoint == second.endpoint && firstConnection.local != second.local)
        otherAccount.connectionId = "another-device"
        precondition(firstConnection.endpoint != otherAccount.directories(in: directory).endpoint)
        let queue = directory.appendingPathComponent("queue.sqlite").path
        let config = CollectorConfig(url: serviceURL, token: "synthetic-local-token", agentId: "default", queuePath: queue)
        let installedInitial = try DesktopIdentity(config: config, requiresLogin: true).current()
        precondition(installedInitial == nil)
        let first = DesktopIdentity(config: config)
        let initial = try first.current()!
        precondition(initial.local)
        let original = first.revision
        try first.save(DesktopCredential(token: "synthetic-session-token", agentId: "work", local: false))
        precondition(first.revision != original)
        let restarted = DesktopIdentity(config: config)
        precondition(first.serviceId == restarted.serviceId)
        let restored = try restarted.current()!
        precondition(restored.token == "synthetic-session-token")
        precondition(restored.agentId == "work")
        try restarted.save(nil)
        let signedOut = try DesktopIdentity(config: config).current()
        precondition(signedOut == nil)
        try restarted.save(DesktopCredential(token: config.token, agentId: "other", local: true))
        let rotated = CollectorConfig(url: serviceURL, token: "rotated-local-token", agentId: "default", queuePath: queue)
        let rotatedIdentity = DesktopIdentity(config: rotated)
        precondition(rotatedIdentity.serviceId == first.serviceId)
        let local = try rotatedIdentity.current()!
        precondition(local.token == "rotated-local-token" && local.agentId == "other")
        let other = CollectorConfig(url: serviceURL + "/other", token: "other-local-token", agentId: "default", queuePath: queue)
        let otherIdentity = DesktopIdentity(config: other, requiresLogin: true)
        precondition(otherIdentity.serviceId != first.serviceId)
        let otherCredential = try otherIdentity.current()
        precondition(otherCredential == nil)
        let auth = directory.appendingPathComponent("auth")
        let files = try FileManager.default.contentsOfDirectory(at: auth, includingPropertiesForKeys: nil)
        precondition(files.count == 1)
        let mode = try FileManager.default.attributesOfItem(atPath: files[0].path)[.posixPermissions] as! NSNumber
        precondition(mode.intValue == 0o600)
        let directoryMode = try FileManager.default.attributesOfItem(atPath: auth.path)[.posixPermissions] as! NSNumber
        precondition(directoryMode.intValue == 0o700)
        let text = try String(contentsOf: files[0], encoding: .utf8)
        precondition(!text.contains(config.token) && !text.contains(rotated.token))
        try Data("broken".utf8).write(to: files[0])
        do { _ = try DesktopIdentity(config: config).current(); preconditionFailure("invalid file accepted") }
        catch is DecodingError {}
        let corrupt = try String(contentsOf: files[0], encoding: .utf8)
        precondition(corrupt == "broken")
        print("native file persistence, logout, isolation and local credential rotation passed")
    }
}
