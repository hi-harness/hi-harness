import AppKit
import Foundation

struct CollectorConfig {
    let url: String
    let token: String
    let queuePath: String
    var statusPath: String {
        URL(fileURLWithPath: queuePath).deletingLastPathComponent().appendingPathComponent("status.json").path
    }
    let agentId: String? = "default"
}

struct BridgeError: Error { let code: String }

enum CollectorApp {
    static func request(_ config: CollectorConfig, _ path: String) -> URLRequest {
        URLRequest(url: URL(string: config.url + path)!)
    }
}

@main struct NativeDirectAccessCheck {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task { @MainActor in
            let args = CommandLine.arguments
            guard args.count >= 5 else {
                fputs("Usage: native-direct-access <mode> <runtimeUrl> <hostToken> <dataDir> [deviceId]\n", stderr)
                exit(2)
            }
            let mode = args[1]
            let runtimeUrl = args[2]
            let hostToken = args[3]
            let dataDir = args[4]
            let config = CollectorConfig(url: runtimeUrl, token: hostToken, queuePath: dataDir + "/queue.sqlite")

            do {
                if mode == "setup" {
                    // 1. Verify DesktopAccounts registers formal account with transferGuest.
                    let unowned = DesktopAccounts(
                        config: config,
                        requiresLogin: false,
                        ownsManagementTarget: { _ in false }
                    )
                    let providers = try await unowned.perform(["action": "providers"]) as? [String: Any]
                    let transferGuest = providers?["transferGuest"] as? String
                    precondition(transferGuest == "local-user", "Expected transferGuest=local-user")

                    let reg = try await unowned.perform([
                        "action": "register",
                        "input": [
                            "username": "native-owner@example.com",
                            "password": "Synthetic-password-1234",
                            "transferGuest": transferGuest!,
                        ],
                    ]) as? [String: Any]
                    precondition(reg?["ok"] as? Bool == true, "Registration must return ok=true")

                    // 2. Unowned target MUST NOT forward X-HH-Host-Credential -> Runtime rejects pairing with 403 forbidden.
                    var unownedBlocked = false
                    do {
                        _ = try await unowned.request("/v1/devices/pairing", post: true, body: [:])
                    } catch let err as BridgeError where err.code == "forbidden" {
                        unownedBlocked = true
                    }
                    precondition(unownedBlocked, "Unowned native DesktopAccounts must not authorize host pairing")

                    // 3. Owned target forwards X-HH-Host-Credential -> enable direct access & issue pairing ticket.
                    let owned = DesktopAccounts(
                        config: config,
                        requiresLogin: false,
                        ownsManagementTarget: { _ in true }
                    )
                    let enabled = try await owned.request(
                        "/v1/direct-access/settings",
                        post: true,
                        body: ["enabled": true, "host": "127.0.0.1", "port": 0]
                    ) as? [String: Any]
                    precondition(enabled?["enabled"] as? Bool == true, "Direct access should be enabled")
                    precondition(enabled?["listening"] as? Bool == true, "Direct access should be listening")

                    let ticket = try await owned.request("/v1/devices/pairing", post: true, body: [:]) as? [String: Any]
                    guard let uri = ticket?["pairingUri"] as? String,
                          let listenAddress = enabled?["listenAddress"] as? String else {
                        preconditionFailure("Missing pairingUri or listenAddress")
                    }
                    let out = try JSONSerialization.data(withJSONObject: [
                        "pairingUri": uri,
                        "listenAddress": listenAddress,
                    ])
                    print(String(data: out, encoding: .utf8)!)
                    exit(0)
                }

                if mode == "remote" {
                    let owned = DesktopAccounts(config: config, requiresLogin: false, ownsManagementTarget: { _ in true })
                    let unowned = DesktopAccounts(config: config, requiresLogin: false, ownsManagementTarget: { _ in false })
                    var uris: [String] = []
                    let builtin = try await owned.request("/v1/hub-access/pairing", post: true, body: [:]) as? [String: Any]
                    uris.append(builtin!["pairingUri"] as! String)
                    _ = try await owned.request("/v1/devices/pairing/clear", post: true, body: [:])
                    for spec in args[7...] {
                        let installed = try await owned.request("/v1/plugins/install", post: true, body: ["spec": spec]) as? [String: Any]
                        let id = installed!["pluginId"] as! String
                        let route = "/v1/plugins/\(id)/http/"
                        let settings: [String: Any] = id == "hub-connector"
                            ? ["relayUrl": args[5], "hostToken": args[6]]
                            : ["bindHost": "127.0.0.1", "port": 0]
                        _ = try await owned.request(route + "connect", post: true, body: settings)
                        do {
                            _ = try await unowned.request(route + "pair-invite", post: true, body: [:])
                            preconditionFailure("Unowned connector must not authorize pairing")
                        } catch let err as BridgeError where err.code == "forbidden" {}
                        let invite = try await owned.request(route + "pair-invite", post: true, body: [:]) as? [String: Any]
                        uris.append(invite!["pairingUri"] as! String)
                        let cleared = try await owned.request(route + "pair-clear", post: true, body: [:]) as? [String: Any]
                        precondition(cleared?["cleared"] as? Int == 1)
                        _ = try await owned.request(route + "disconnect", post: true, body: [:])
                    }
                    print(String(data: try JSONSerialization.data(withJSONObject: uris), encoding: .utf8)!)
                    exit(0)
                }

                if mode == "verify-and-revoke" {
                    let deviceId = args[5]
                    let owned = DesktopAccounts(
                        config: config,
                        requiresLogin: false,
                        ownsManagementTarget: { _ in true }
                    )
                    let listRes = try await owned.request("/v1/devices") as? [String: Any]
                    let items = listRes?["items"] as? [[String: Any]] ?? []
                    precondition(items.contains(where: { ($0["deviceId"] as? String) == deviceId }), "Paired device must appear in native listDevices")

                    let revokeRes = try await owned.request("/v1/devices/\(deviceId)/revoke", post: true, body: [:]) as? [String: Any]
                    precondition(revokeRes?["revoked"] as? Bool == true, "Native revokeDevice must succeed")

                    let listAfter = try await owned.request("/v1/devices") as? [String: Any]
                    let itemsAfter = listAfter?["items"] as? [[String: Any]] ?? []
                    precondition(!itemsAfter.contains(where: { ($0["deviceId"] as? String) == deviceId }), "Revoked device must disappear from listDevices")

                    let disabled = try await owned.request("/v1/direct-access/settings", post: true, body: ["enabled": false]) as? [String: Any]
                    precondition(disabled?["enabled"] as? Bool == false && disabled?["listening"] as? Bool == false, "Direct access should disable cleanly")

                    print("native direct-access bridge passed")
                    exit(0)
                }

                fputs("Unknown mode: \(mode)\n", stderr)
                exit(2)
            } catch {
                fputs("NativeDirectAccessCheck failed: \(error)\n", stderr)
                exit(1)
            }
        }
        app.run()
    }
}
