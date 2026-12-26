import Foundation

@main struct CheckRecovery {
    static func main() async throws {
        let args = CommandLine.arguments
        let profile = URL(fileURLWithPath: args[1])
        let resources = URL(fileURLWithPath: args[2])
        if args[3] == "image" {
            precondition(DesktopInstallGuide.requiresInstallation(profile))
            precondition(!DesktopInstallGuide.requiresInstallation(resources))
            return
        }
        precondition(RuntimeRecovery(directory: profile, resources: resources, busyDataRoot: nil) == nil)
        precondition(RuntimeRecovery(directory: profile, resources: resources, busyDataRoot: "data") == nil)
        guard let recovery = RuntimeRecovery(directory: profile, resources: resources, busyDataRoot: args[4]) else {
            fatalError("Missing busy storage root")
        }
        if args[3] == "unknown" {
            precondition(recovery.owner() == nil)
            return
        }
        guard let owner = recovery.owner() else { fatalError("Missing verified lock owner") }
        switch args[3] {
        case "live":
            precondition(!owner.orphaned)
            await recovery.recover(owner)
            precondition(recovery.owner() == owner)
        case "changed":
            precondition(owner.orphaned)
            let file = URL(fileURLWithPath: args[4]).appendingPathComponent(".storage.lock")
            let original = try Data(contentsOf: file)
            var lock = try JSONSerialization.jsonObject(with: original) as! [String: Any]
            lock["token"] = UUID().uuidString
            try JSONSerialization.data(withJSONObject: lock).write(to: file)
            precondition(recovery.owner() != owner)
            await recovery.recover(owner)
            try original.write(to: file)
            precondition(recovery.owner() == owner)
        case "recover":
            precondition(owner.orphaned)
            await recovery.recover(owner)
        default: fatalError("Unexpected recovery test")
        }
    }
}
