import AppKit

/// A read-only image can disappear while both the app and its bundled Node are mapped.
enum DesktopInstallGuide {
    static func requiresInstallation(_ bundle: URL) -> Bool {
        let url = bundle.resolvingSymlinksInPath()
        guard let volume = try? url.resourceValues(forKeys: [.volumeIsReadOnlyKey, .volumeURLKey]),
              volume.volumeIsReadOnly == true, let root = volume.volume else { return false }
        return root.path != "/"
    }

    @MainActor static func present(for bundle: URL) {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        app.finishLaunching()
        app.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = DesktopLanguage.text("请先安装 hi harness", "Install hi harness first")
        alert.informativeText = DesktopLanguage.text(
            "请将 \(bundle.lastPathComponent) 拖入「应用程序」文件夹，再从那里打开。直接从只读磁盘运行时，弹出磁盘会中断任务。",
            "Drag \(bundle.lastPathComponent) into Applications and open it from there. Ejecting a read-only disk while the app is running can interrupt tasks.")
        alert.addButton(withTitle: DesktopLanguage.text("在访达中显示", "Show in Finder"))
        alert.addButton(withTitle: DesktopLanguage.text("退出", "Quit"))
        if alert.runModal() == .alertFirstButtonReturn {
            NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications", isDirectory: true))
            NSWorkspace.shared.activateFileViewerSelecting([bundle])
        }
    }
}
