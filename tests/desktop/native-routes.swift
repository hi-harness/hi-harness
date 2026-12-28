import Foundation

@main struct Main {
    static func main() {
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "GET", path: "/v1/harness-installations/qwen-code/status"))
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: "/v1/harness-installations/qwen-code/install"))
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: "/v1/harness-installations/qwen-code/install/cancel"))
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: "/v1/harness-installations/claude-code/install/cancel"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "GET", path: "/v1/harness-installations/qwen-code/install/cancel"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: "/v1/harness-installations/qwen-code/unknown"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: "/v1/harness-installations/qwen-code/install/cancel/extra"))

        let mimo = "/v1/harness-installations/mimo"
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "GET", path: mimo + "/status"))
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: mimo + "/install"))
        precondition(DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: mimo + "/install/cancel"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: mimo + "/status"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "GET", path: mimo + "/install"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "GET", path: mimo + "/install/cancel"))
        precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "DELETE", path: mimo + "/install/cancel"))
        for suffix in ["/connect", "/connect/cancel", "/status/cancel", "/install/cancel/extra"] {
            precondition(!DesktopLocation.allowsHarnessInstallRoute(verb: "POST", path: mimo + suffix))
        }
        print("native harness install route checks passed")
    }
}
