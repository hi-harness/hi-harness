import AppKit
import ApplicationServices

// Drive only the given PID in the test's private installation.
guard AXIsProcessTrusted() else { exit(77) }
let args = CommandLine.arguments
guard args.count == 4, let pid = pid_t(args[1]) else { exit(1) }
let bundle = URL(fileURLWithPath: args[2]).resolvingSymlinksInPath().path

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var result: CFTypeRef?
    AXUIElementCopyAttributeValue(element, name as CFString, &result)
    return result
}
let application = AXUIElementCreateApplication(pid)
let deadline = Date().addingTimeInterval(45)
while Date() < deadline {
    guard let app = NSRunningApplication(processIdentifier: pid),
          app.bundleURL?.resolvingSymlinksInPath().path == bundle else {
        Thread.sleep(forTimeInterval: 0.2)
        continue
    }
    let windows = attribute(application, "AXWindows") as? [AXUIElement] ?? []
    if args[3] == "closed", windows.isEmpty { exit(0) }
    for window in windows {
        if args[3] == "close" || args[3] == "front" {
            guard attribute(window, "AXSubrole") as? String == "AXStandardWindow",
                  let close = attribute(window, "AXCloseButton") else { continue }
            if args[3] == "front" {
                if app.isActive && attribute(window,"AXMain") as? Bool == true { exit(0) }
                continue
            }
            exit(AXUIElementPerformAction(close as! AXUIElement, kAXPressAction as CFString) == .success ? 0 : 6)
        }
        let buttons = (attribute(window, "AXChildren") as? [AXUIElement] ?? []).filter {
            attribute($0, "AXRole") as? String == "AXButton"
        }
        let titles = buttons.compactMap { attribute($0, "AXTitle") as? String }
        guard titles.contains("Switch to running app") else { continue }
        guard !titles.contains("Recover and retry"),
              let retry = buttons.first(where: { attribute($0, "AXTitle") as? String == "Try again" })
              else { exit(2) }
        if args[3] == "inspect" { exit(0) }
        if args[3] == "switch" {
            guard let button = buttons.first(where: { attribute($0, "AXTitle") as? String == "Switch to running app" })
                else { exit(7) }
            if !app.isActive {
                AXUIElementSetAttributeValue(application, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                continue
            }
            exit(AXUIElementPerformAction(button, kAXPressAction as CFString) == .success ? 0 : 8)
        }
        if args[3] == "closed" { continue }
        guard args[3] == "retry", !app.isTerminated else { exit(3) }
        exit(AXUIElementPerformAction(retry, kAXPressAction as CFString) == .success ? 0 : 4)
    }
    Thread.sleep(forTimeInterval: 0.2)
}
exit(5)
