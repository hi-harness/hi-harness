import AppKit
import Foundation

struct CollectorConfig {
    let url: String
    let token = "shutdown-test-token"
    let queuePath: String
    var statusPath: String { URL(fileURLWithPath: queuePath).deletingLastPathComponent().appendingPathComponent("status.json").path }
    let agentId: String? = "first"
}
struct BridgeError: Error { let code: String }
enum CollectorApp {
    static func request(_ config: CollectorConfig, _ path: String) -> URLRequest {
        URLRequest(url: URL(string: config.url + path)!)
    }
}

@main struct CompanionShutdownTest {
    @MainActor static func main() {
        var publisher = CompanionUnreadPublisher()
        let empty = CompanionUnread(main: false, goalIds: [])
        precondition(publisher.shouldPublish(identity: "first", unread: empty))
        precondition(!publisher.shouldPublish(identity: "first", unread: empty))
        precondition(publisher.shouldPublish(identity: "first", unread: CompanionUnread(main: true, goalIds: [])))
        let goals = CompanionUnread(main: true, goalIds: ["goal"])
        precondition(publisher.shouldPublish(identity: "first", unread: goals))
        precondition(publisher.shouldPublish(identity: "second", unread: goals))
        publisher = CompanionUnreadPublisher()
        precondition(publisher.shouldPublish(identity: "second", unread: goals))

        var dock = CompanionPetDock()
        let pet = CGRect(x: 10, y: 10, width: 100, height: 100)
        let message = CGRect(x: 100, y: 100, width: 160, height: 60)
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: false))
        precondition(dock.isCompact(pet: pet, messages: [message], canDock: true))
        dock.expand()
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: true))
        // Losing key status must not end a manual expansion over the same text.
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: false))
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: true))
        precondition(!dock.isCompact(pet: pet, messages: [], canDock: false))
        precondition(dock.isCompact(pet: pet, messages: [message], canDock: true))
        precondition(!dock.isCompact(pet: nil, messages: [message], canDock: true))

        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task { @MainActor in
            let config = CollectorConfig(url: CommandLine.arguments[1], queuePath: CommandLine.arguments[2] + "/queue.sqlite")
            let accounts = DesktopAccounts(config: config, requiresLogin: false)
            let model = DesktopCompanion(accounts: accounts, config: config)
            var opened = false
            model.onOpen = { _ in opened = true }
            model.isForeground = { false }
            do {
                try model.setPetScale(0.25)
                precondition(model.petScale == 0.25)
                try model.setPetScale(5)
                precondition(model.petScale == 5)
                for invalid in [0.24, 5.01, Double.nan] {
                    do {
                        try model.setPetScale(invalid)
                        preconditionFailure("Invalid scale accepted")
                    } catch { precondition(model.petScale == 5) }
                }
                let restored = DesktopCompanion(accounts: accounts, config: config)
                precondition(restored.petScale == 5)
                try model.setPetScale(1)
                // Exercise the actual transport without ever creating a visible pet or window.
                model.resetIdentity()
                try await until { model.items.count == 1 }
                let usage = model.usage
                precondition(usage.mode == .closed && usage.profiles == nil)
                usage.hover(true)
                try await until { usage.updatedAt != nil }
                precondition(usage.mode == .preview && usage.profiles?.first?.limits.first?.remainingPercent == 0)
                usage.hover(false)
                try await until { usage.mode == .closed }
                usage.toggle()
                try await until { usage.updatedAt != nil }
                precondition(usage.mode == .pinned)
                _ = try await accounts.request("/test/invalidate", post: true)
                for _ in 0..<100 {
                    let status = try await accounts.request("/test/status") as! [String: Any]
                    if status["waiting"] as? Bool == true { break }
                    try await Task.sleep(nanoseconds: 50_000_000)
                }
                let status = try await accounts.request("/test/status") as! [String: Any]
                guard status["waiting"] as? Bool == true else { throw NSError(domain: "shutdown-request-not-started", code: 1) }
                model.close()
                precondition(usage.mode == .closed && usage.profiles == nil && usage.updatedAt == nil)
                guard model.items.isEmpty && model.activeWork.isEmpty && model.speech == nil else { throw NSError(domain: "shutdown-left-visible-state", code: 2) }
                guard model.unreadCount == 0 && model.runningCount == 0 && model.queuedCount == 0 else { throw NSError(domain: "shutdown-left-work-state", code: 3) }
                _ = try await accounts.request("/test/release", post: true)
                model.resetIdentity()
                model.open()
                model.togglePanel()
                try await Task.sleep(nanoseconds: 1_200_000_000)
                guard model.items.isEmpty && model.speech == nil && !opened else { throw NSError(domain: "shutdown-revived", code: 4) }
                guard app.windows.isEmpty else { throw NSError(domain: "shutdown-created-window", code: 5) }
                let after = try await accounts.request("/test/status") as! [String: Any]
                guard after["notificationRequests"] as? Int == 2 else { throw NSError(domain: "shutdown-restarted-requests", code: 6) }
                model.close()
                print("native companion shutdown passed")
                exit(0)
            } catch {
                model.close()
                FileHandle.standardError.write(Data("native companion shutdown failed: \(error)\n".utf8))
                exit(1)
            }
        }
        app.run()
    }
    @MainActor static func until(_ predicate: () -> Bool) async throws {
        for _ in 0..<100 {
            if predicate() { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw NSError(domain: "companion-shutdown", code: 1)
    }
}
