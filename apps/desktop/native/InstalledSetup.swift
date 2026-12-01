import AppKit
import Foundation
import WebKit

private final class StartupPanelView: NSView {
    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        super.hitTest(point) == nil ? nil : self
    }
}

private struct InstalledSetupSave: Decodable {
    let settings: InstalledSettings
    let token: String
}

// Uses the same React assets, design tokens, and trusted scheme as the main desktop.
@MainActor final class InstalledSetup: NSObject, NSWindowDelegate, WKScriptMessageHandlerWithReply, WKURLSchemeHandler, WKNavigationDelegate {
    let window: NSWindow
    var onLaunchContentReady: ((NSWindow) -> Void)?
    private let runtime: BundledRuntime
    private var settings: InstalledSettings
    private let defaultDecision: InstalledSettings.Decision
    private let settingsOnly: Bool
    private let onSave: () async throws -> Void
    private let accounts: DesktopAccounts
    private let config: CollectorConfig
    private let location: DesktopLocation
    private var web: WKWebView!
    private var inspection: Task<[String: Any], Error>?
    private var busy = false

    init(runtime: BundledRuntime, settings: InstalledSettings, defaultDecision: InstalledSettings.Decision, settingsOnly: Bool, config: CollectorConfig, onSave: @escaping () async throws -> Void) throws {
        self.runtime = runtime; self.settings = settings; self.defaultDecision = defaultDecision; self.settingsOnly = settingsOnly; self.onSave = onSave
        accounts = DesktopAccounts(config: config)
        self.config = config
        location = try DesktopLocation(arguments: [])
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 960, height: 780), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        super.init()
        window.title = settingsOnly ? DesktopLanguage.text("hi harness · 执行器设置", "hi harness · Runtime settings") : DesktopLanguage.text("欢迎使用 hi harness", "Welcome to hi harness")
        window.titlebarAppearsTransparent = true; window.backgroundColor = NSColor(calibratedWhite: 0.988, alpha: 1)
        window.isReleasedWhenClosed = false; window.minSize = NSSize(width: 680, height: 660); window.delegate = self
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "hh")
        DesktopLanguage.install(in: configuration)
        configuration.setURLSchemeHandler(self, forURLScheme: "hh")
        web = WKWebView(frame: .zero, configuration: configuration); web.navigationDelegate = self
        window.contentView = web
        runtime.onCodexCliProgress = { [weak self] progress in
            guard let self else { return }
            let payload: Any = progress?.payload ?? NSNull()
            guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed]),
                  let json = String(data: data, encoding: .utf8) else { return }
            self.web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('hh-codex-cli-progress', {detail: \(json)}))", completionHandler: nil)
        }
        web.load(URLRequest(url: location.entry(page: settingsOnly ? "setup-settings" : "setup")))
    }
    func show() {
        NSApplication.shared.setActivationPolicy(.regular); window.center()
        if onLaunchContentReady == nil {
            window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
        } else {
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.orderFront(nil)
        }
    }
    func windowWillClose(_ notification: Notification) { accounts.cancelLogin(); runtime.cancelLogin() }
    func close() { web.configuration.userContentController.removeScriptMessageHandler(forName: "hh", contentWorld: .page); window.close() }
    func hide() { window.orderOut(nil) }
    func notifyLanguageRestartFailed() {
        web.evaluateJavaScript("window.dispatchEvent(new Event('hh-language-restart-failed'))", completionHandler: nil)
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(location.allows(navigationAction.request.url) ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        do {
            guard let url = task.request.url else { throw DesktopLocationError.invalidBundledAsset }
            let (response, data) = try location.bundledResponse(url, root: runtime.resources.appendingPathComponent("web"))
            task.didReceive(response); task.didReceive(data); task.didFinish()
        } catch { task.didFailWithError(error) }
    }
    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, location.allows(message.frameInfo.request.url),
              let body = message.body as? [String: Any] else { replyHandler(nil, "invalid_request"); return }
        if body["method"] as? String == "launchContentReady" {
            let show = onLaunchContentReady
            onLaunchContentReady = nil
            show?(window)
            replyHandler(NSNull(), nil)
            return
        }
        if body["method"] as? String == "setDesktopLanguage" {
            guard let value = body["locale"] as? String, let language = DesktopLanguage(rawValue: value) else {
                replyHandler(nil, "invalid_request"); return
            }
            language.save()
            replyHandler(NSNull(), nil)
            return
        }
        if body["method"] as? String == "restartDesktopForLanguage" {
            guard !busy, let installed = CollectorApp.installed, !installed.quitting else {
                replyHandler(nil, "conflict"); return
            }
            do {
                guard try DesktopLanguage.prepareRestart() else { replyHandler(nil, "conflict"); return }
                replyHandler(NSNull(), nil)
                Task { await installed.restartForLanguage() }
            } catch { replyHandler(nil, "restart_failed") }
            return
        }
        guard body["method"] as? String == "installedSetup", let action = body["action"] as? String else {
            replyHandler(nil, "invalid_request")
            return
        }
        Task {
            do { replyHandler(try await perform(action, body), nil) }
            catch { replyHandler(nil, (error as? BridgeError)?.code ?? (error as? InstalledError)?.errorDescription ?? DesktopLanguage.text("暂时无法完成设置，请检查本地运行日志。", "Could not complete setup. Check the local runtime log.")) }
        }
    }
    private func inspectCodex() async throws -> [String: Any] {
        if let inspection { return try await inspection.value }
        let pending = Task { @MainActor [self] () throws -> [String: Any] in
            if let path = try await runtime.prepareCodexDistribution() { settings.codexPath = path }
            if let found = await runtime.resolveCodexPath(settings.codexPath) { settings.codexPath = found }
            var status: [String: Any]
            do {
                let isolated = settings.isolatedCodexHome == true
                let inspectLogin = settingsOnly || !runtime.usesManagedCodex
                let (version, loginStatus) = try await runtime.checkCodex(settings.codexPath, isolated: isolated, includeLogin: inspectLogin)
                var reuseLocalLogin = false
                let inspectReuse = settings.reuseLocalCodexLogin == true
                if inspectLogin && isolated && inspectReuse {
                    reuseLocalLogin = try await runtime.canReuseCodexLogin()
                }
                status = ["state": !inspectLogin || loginStatus == "chatgpt" || reuseLocalLogin ? "ready" : "login",
                          "version": version, "reused": reuseLocalLogin]
                status["loginStatus"] = reuseLocalLogin ? "localChatgpt" : loginStatus
                if reuseLocalLogin {
                    status["detail"] = DesktopLanguage.text("hi harness 的会话保存在独立目录。", "hi harness stores its sessions in a separate directory.")
                } else if !inspectLogin {
                    status["detail"] = DesktopLanguage.codexReadyForModels
                }
            } catch {
                let issue = (error as? CodexEnvironmentIssue) ?? .invalid
                if case .missing = issue {
                    status = ["state": "missing", "detail": issue.localizedDescription]
                } else {
                    status = ["state": "failed", "detail": issue.localizedDescription]
                }
            }
            #if arch(arm64)
            status["canRepair"] = status["state"] as? String == "missing" || status["state"] as? String == "failed"
            #endif
            let accountStatus: Any = settingsOnly ? ["session": NSNull(), "revision": NSNull()] : try await account(["action": "session"])
            let providers: Any = settingsOnly ? ["items": []] : try await account(["action": "providers"])
            return ["accountStatus": accountStatus, "providers": providers, "settings": try JSONSerialization.jsonObject(with: JSONEncoder().encode(settings)),
                    "decisionProviders": try runtime.decisionProviders(), "defaults": try JSONSerialization.jsonObject(with: JSONEncoder().encode(defaultDecision)), "codex": status]
        }
        inspection = pending; defer { inspection = nil }
        return try await pending.value
    }
    private func account(_ input: [String: Any]) async throws -> Any {
        let previous = accounts.identity.revision
        let result = try await accounts.perform(input)
        if previous != accounts.identity.revision {
            runtime.updateDiagnosticSession(url: config.url, credential: try? accounts.identity.current())
            try DesktopCollector.endInterval(config)
        }
        return result
    }
    private func perform(_ action: String, _ body: [String: Any]) async throws -> Any {
        if action == "inspect" { return try await inspectCodex() }
        if action == "loginOptions", !settingsOnly {
            let status = try await account(["action": "session"])
            let providers = try await account(["action": "providers"])
            return ["accountStatus": status, "providers": providers]
        }
        guard !busy else { throw BridgeError(code: "conflict") }
        busy = true; defer { busy = false }
        switch action {
        case "signIn":
            guard !settingsOnly, let input = body["input"] as? [String: Any], let action = input["action"] as? String,
                  ["register", "login", "externalLogin", "local"].contains(action) else { throw BridgeError(code: "invalid_request") }
            _ = try await account(input)
            return try await account(["action": "session"])
        case "signOut":
            guard !settingsOnly else { throw BridgeError(code: "invalid_request") }
            return try await account(["action": "logout", "identity": accounts.identity.revision])
        case "chooseCodex":
            let panel = NSOpenPanel(); panel.canChooseDirectories = false; panel.canChooseFiles = true; panel.showsHiddenFiles = true; panel.message = DesktopLanguage.text("选择本机已安装的 codex 可执行文件", "Select the installed Codex executable")
            let response = await panel.beginSheetModal(for: window)
            if response == .OK, let url = panel.url {
                if let inspection { _ = try await inspection.value }
                settings.codexPath = url.path
            }
            return try await inspectCodex()
        case "repairCodex":
            do {
                let path = try await runtime.installCodexCli(setup: true)
                if let inspection { _ = try await inspection.value }
                settings.codexPath = path
                return try await inspectCodex()
            } catch let error as HarnessSetupError {
                throw InstalledError.message(error.code == "codex_release_unavailable" ? DesktopLanguage.text("暂时无法查询 Codex 安装包，请检查网络后重试。", "Could not find the Codex installer. Check your connection and try again.") : DesktopLanguage.text("未能修复 Codex，请检查网络后重试。", "Could not repair Codex. Check your connection and try again."))
            }
        case "loginCodex":
            try await runtime.login(settings.codexPath, isolated: settings.isolatedCodexHome == true)
            settings.reuseLocalCodexLogin = false
            return try await inspectCodex()
        case "instructions":
            NSWorkspace.shared.open(URL(string: "https://developers.openai.com/codex/cli")!); return ["ok": true]
        case "openLog":
            NSWorkspace.shared.selectFile(runtime.directory.appendingPathComponent("runtime.log").path, inFileViewerRootedAtPath: runtime.directory.path); return ["ok": true]
        case "save":
            guard let input = body["input"] else { throw BridgeError(code: "invalid_request") }
            let value = try JSONDecoder().decode(InstalledSetupSave.self, from: JSONSerialization.data(withJSONObject: input))
            if !settingsOnly {
                _ = try await account(["action": "session"])
                guard try accounts.identity.current() != nil else { throw BridgeError(code: "unauthenticated") }
            }
            // Keep executable discovery and credential reuse under the native host's control.
            var updated = value.settings
            updated.codexPath = settings.codexPath
            updated.isolatedCodexHome = value.settings.isolatedCodexHome ?? settings.isolatedCodexHome
            updated.reuseLocalCodexLogin = settings.reuseLocalCodexLogin
            if updated.isolatedCodexHome == true && settings.isolatedCodexHome != true {
                updated.reuseLocalCodexLogin = false
            } else if updated.isolatedCodexHome != true {
                updated.reuseLocalCodexLogin = nil
            }
            let restore = try await runtime.save(updated, token: value.token, completeFirstRun: !settingsOnly)
            settings = updated
            try await onSave()
            hide()
            showCodexRestoreResult(restore)
            return ["ok": true]
        default: throw BridgeError(code: "invalid_request")
        }
    }
}

private func installedRuntimeMessage(_ error: Error) -> String {
    if let message = (error as? InstalledError)?.errorDescription { return message }
    NSLog("Installed Runtime operation failed: %@", error.localizedDescription)
    return DesktopLanguage.text("无法完成操作。请查看运行日志后重试。", "Could not complete the operation. Check the runtime log and try again.")
}

@MainActor private func showCodexRestoreResult(_ restore: CodexRestoreResult?) {
    if let restore, restore.restored != 0 || restore.remaining != 0 {
        let alert = NSAlert()
        alert.messageText = restore.remaining == 0 ? DesktopLanguage.text("已恢复 Codex 会话", "Codex sessions restored") : DesktopLanguage.text("隔离已关闭，部分旧会话尚未确认恢复", "Isolation is off. Some session restores are unconfirmed.")
        if let restored = restore.restored, let remaining = restore.remaining {
            alert.informativeText = remaining == 0
                ? DesktopLanguage.text("已恢复 \(restored) 条由 hi harness 归档的会话。显示时间取决于 Codex 客户端的侧栏同步。", "hi harness restored \(restored) sessions it had archived. They appear when Codex refreshes its sidebar.")
                : DesktopLanguage.text("已恢复 \(restored) 条，还有 \(remaining) 条待核对，可在 Codex 的归档列表查看。", "hi harness restored \(restored) sessions. Check \(remaining) remaining sessions in Codex’s archive.")
        } else {
            alert.informativeText = DesktopLanguage.text("可在 Codex 的归档列表查看旧会话。", "View older sessions in the Codex archive.")
        }
        alert.addButton(withTitle: DesktopLanguage.text("关闭", "Close"))
        alert.runModal()
    }
}

@MainActor final class InstalledApplication: NSObject, NSApplicationDelegate {
    private enum StartupProgress { case indeterminate, fraction(Double) }
    let runtime: BundledRuntime
    private let updates: DesktopUpdates
    private var setup: InstalledSetup?
    private var desktop: DesktopWindow?
    private var config: CollectorConfig?
    private(set) var quitting = false
    private var readyToQuit = false
    private var switchingIsolation = false
    private var codexUpdate: Task<Void, Error>?
    private var startupPanel: NSPanel?
    private var startupAnimation: Timer?
    private var startupStatus: NSTextField?
    private var startupProgress: NSProgressIndicator?
    private var startupYieldedFocus = false
    init(resources: URL, directory: URL) { runtime = BundledRuntime(resources: resources, directory: directory); updates = DesktopUpdates(resources: resources, directory: directory); super.init() }
    func launch() {
        NSApplication.shared.delegate = self
        updates.canNotify = { false }
        updates.onInstallReady = { [weak self] in
            guard let self else { throw BridgeError(code: "unavailable") }
            try await self.quitForUpdate()
        }
        DesktopWindow.installMenu(updates: updates)
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        CollectorApp.petAppLink?.application(application, open: urls)
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(workspaceDidActivate(_:)),
            name: NSWorkspace.didActivateApplicationNotification, object: nil)
        startWithLoading()
    }

    private func startWithLoading() {
        showStartupPanel(onLaunch: true)
        runtime.onCodexCliProgress = { [weak self] progress in self?.updateStartupCodexProgress(progress) }
        Task { [weak self] in
            guard let self else { return }
            do {
                let settings = try runtime.launchSettings()
                if settings == nil || settings?.firstRunSetupPending == true {
                    updateStartupStatus(DesktopLanguage.startupPreparingSetup, progress: .indeterminate)
                    config = try await runtime.start(setup: true)
                    guard !quitting else { return }
                    try showSetup(runtime.readSettings())
                } else {
                    try await startDesktop()
                }
                updates.start()
            } catch {
                if !quitting { startupFailed(error) }
            }
        }
    }
    private func showStartupPanel(onLaunch: Bool) {
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 112, height: 128),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        // The initial presentation also has to work when macOS declines app activation.
        panel.hidesOnDeactivate = false
        panel.isMovable = true
        let icon = NSImageView()
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 96),
            icon.heightAnchor.constraint(equalToConstant: 96),
        ])
        let label = NSTextField(labelWithString: DesktopLanguage.startupTitle)
        label.textColor = .labelColor
        label.font = .systemFont(ofSize: 13, weight: .semibold)
        label.translatesAutoresizingMaskIntoConstraints = false
        let badge = NSVisualEffectView()
        badge.translatesAutoresizingMaskIntoConstraints = false
        badge.material = .popover
        badge.blendingMode = .behindWindow
        badge.state = .active
        badge.wantsLayer = true
        badge.layer?.cornerRadius = 7
        badge.layer?.masksToBounds = true
        badge.addSubview(label)
        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: badge.topAnchor, constant: 3),
            label.bottomAnchor.constraint(equalTo: badge.bottomAnchor, constant: -3),
            label.leadingAnchor.constraint(equalTo: badge.leadingAnchor, constant: 6),
            label.trailingAnchor.constraint(equalTo: badge.trailingAnchor, constant: -6),
        ])
        let content = StartupPanelView(frame: NSRect(origin: .zero, size: panel.frame.size))
        content.addSubview(icon)
        content.addSubview(badge)
        NSLayoutConstraint.activate([
            icon.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            icon.topAnchor.constraint(equalTo: content.topAnchor, constant: 4),
            badge.topAnchor.constraint(equalTo: icon.bottomAnchor, constant: 5),
            badge.centerXAnchor.constraint(equalTo: content.centerXAnchor),
        ])
        let progress = NSProgressIndicator()
        progress.style = .bar
        progress.minValue = 0; progress.maxValue = 1
        progress.isHidden = true
        progress.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(progress)
        NSLayoutConstraint.activate([
            progress.widthAnchor.constraint(equalToConstant: 280),
            progress.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            progress.topAnchor.constraint(equalTo: badge.bottomAnchor, constant: 8),
        ])
        startupStatus = label
        startupProgress = progress
        panel.contentView = content
        startupPanel = panel
        startupYieldedFocus = !onLaunch && !NSApp.isActive
        let pointer = NSEvent.mouseLocation
        if let screen = NSScreen.screens.first(where: { $0.frame.contains(pointer) }) ?? NSScreen.main {
            let bounds = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(
                x: (bounds.midX - panel.frame.width / 2).rounded(),
                y: (bounds.midY - panel.frame.height / 2).rounded()
            ))
        }
        configureStartupAnimation(icon)
        content.layoutSubtreeIfNeeded()
        if !startupYieldedFocus {
            panel.orderFrontRegardless()
            panel.displayIfNeeded()
        }
        if onLaunch, let duration = CollectorApp.startupElapsedTime() {
            NSLog("hi harness startup Pet displayed: %d ms", duration)
        }
    }
    private func updateStartupCodexProgress(_ progress: CodexCliProgress?) {
        guard let progress else {
            updateStartupStatus(DesktopLanguage.startupTitle)
            return
        }
        if progress.phase == .downloading, let received = progress.receivedBytes, let total = progress.totalBytes, total > 0 {
            let fraction = min(1, max(0, Double(received) / Double(total)))
            let format = ByteCountFormatter()
            format.countStyle = .file; format.allowedUnits = [.useMB]
            let text = DesktopLanguage.codexStartupDownloading(percent: Int(fraction * 100),
                received: format.string(fromByteCount: Int64(received)), total: format.string(fromByteCount: Int64(total)))
            updateStartupStatus(text, progress: .fraction(fraction))
        } else {
            switch progress.phase {
            case .checking, .downloading: updateStartupStatus(DesktopLanguage.codexStartupChecking, progress: .indeterminate)
            case .verifying: updateStartupStatus(DesktopLanguage.codexStartupVerifying, progress: .indeterminate)
            case .installing, .activating: updateStartupStatus(DesktopLanguage.codexStartupInstalling, progress: .indeterminate)
            }
        }
    }
    private func updateStartupStatus(_ text: String, progress: StartupProgress? = nil) {
        guard let panel = startupPanel, let label = startupStatus, let bar = startupProgress else { return }
        label.stringValue = text
        bar.isHidden = progress == nil
        switch progress {
        case .indeterminate:
            bar.isIndeterminate = true
            bar.startAnimation(nil)
        case .fraction(let value):
            bar.stopAnimation(nil)
            bar.isIndeterminate = false
            bar.doubleValue = value
        case nil:
            bar.stopAnimation(nil)
        }
        let width = max(progress == nil ? 112 : 360, ceil(label.intrinsicContentSize.width) + 48)
        let height: CGFloat = progress == nil ? 128 : 170
        let frame = panel.frame
        if frame.width != width || frame.height != height {
            panel.setFrame(NSRect(x: frame.midX - width / 2, y: frame.maxY - height, width: width, height: height), display: true)
        }
        panel.contentView?.layoutSubtreeIfNeeded()
        panel.displayIfNeeded()
    }
    private func configureStartupAnimation(_ icon: NSImageView) {
        let cachedFile = StartupPetAnimation.cacheURL(collector: runtime.directory.appendingPathComponent("collector"))
        let cached = (try? Data(contentsOf: cachedFile)).flatMap {
            try? JSONDecoder().decode(StartupPetAnimation.self, from: $0)
        }
        let frames: [NSImage]
        let clip: PetClip
        if let cached, let images = try? cached.images() {
            frames = images
            clip = PetClip(frames: Array(images.indices), durationsMs: cached.durationsMs)
        } else {
            let bundle = runtime.resources.appendingPathComponent("companion/default-pet")
            guard let resource = try? PetResource.bundled(at: bundle) else { return }
            var choices = PetMotionChoices()
            let selected = choices.choose(.waiting, definition: resource.definition, at: 0)
            frames = selected.frames.map { resource.cells[resource.definition.cell($0, in: selected)] }
            clip = PetClip(frames: Array(frames.indices), durationsMs: selected.durationsMs)
        }
        icon.image = frames[clip.frames[0]]
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let started = ProcessInfo.processInfo.systemUptime
        let timer = Timer(timeInterval: 1 / 30, repeats: true) { [weak icon] _ in
            guard let icon else { return }
            let image = frames[clip.frame(at: ProcessInfo.processInfo.systemUptime - started)]
            if icon.image !== image { icon.image = image }
        }
        RunLoop.main.add(timer, forMode: .common)
        startupAnimation = timer
    }
    private func dismissStartupPanel() {
        startupAnimation?.invalidate(); startupAnimation = nil
        startupPanel?.orderOut(nil); startupPanel = nil
        startupStatus = nil; startupProgress = nil
    }
    private func revealStartupWindow(_ window: NSWindow) {
        guard startupPanel != nil, !quitting else { return }
        window.alphaValue = 1
        window.ignoresMouseEvents = false
        if startupYieldedFocus {
            window.orderBack(nil)
        } else {
            window.makeKeyAndOrderFront(nil)
            window.orderFrontRegardless()
        }
        dismissStartupPanel()
    }
    private func startupFailed(_ error: Error) {
        dismissStartupPanel()
        let alert = NSAlert()
        alert.messageText = DesktopLanguage.text("hi harness 启动失败", "hi harness could not start")
        alert.informativeText = installedRuntimeMessage(error)
        alert.addButton(withTitle: DesktopLanguage.text("重试", "Try again"))
        alert.addButton(withTitle: DesktopLanguage.text("退出", "Quit"))
        let logFile = runtime.directory.appendingPathComponent("runtime.log")
        if FileManager.default.fileExists(atPath: logFile.path) {
            alert.addButton(withTitle: DesktopLanguage.text("在 Finder 中显示运行日志", "Show runtime log in Finder"))
        }
        NSApp.activate(ignoringOtherApps: true)
        var response = alert.runModal()
        while response == .alertThirdButtonReturn {
            NSWorkspace.shared.selectFile(logFile.path, inFileViewerRootedAtPath: runtime.directory.path)
            response = alert.runModal()
        }
        if response == .alertFirstButtonReturn {
            Task {
                await desktop?.stopCollector()
                do {
                    try await runtime.stop()
                    config = nil
                    startWithLoading()
                    setup?.close(); setup = nil
                    desktop?.close(); desktop = nil
                } catch { present(error) }
            }
        } else { NSApp.terminate(nil) }
    }
    private func showSetup(_ settings: InstalledSettings, settingsOnly: Bool = false) throws {
        setup?.close()
        guard let config else { throw InstalledError.message(DesktopLanguage.text("请先启动本地账号服务。", "Start the local account service first.")) }
        setup = try InstalledSetup(runtime: runtime, settings: settings, defaultDecision: try runtime.decisionDefaults(), settingsOnly: settingsOnly, config: config) { [weak self] in
            try await self?.startDesktop()
        }
        if startupPanel != nil {
            setup?.onLaunchContentReady = { [weak self] in self?.revealStartupWindow($0) }
        }
        setup?.show()
    }
    private func openSettings() async {
        guard !switchingIsolation else { return }
        do {
            if config == nil { config = try await runtime.start(setup: true) }
            try showSetup(runtime.readSettings(), settingsOnly: desktop != nil)
        } catch { present(error) }
    }
    private func setCodexIsolation(_ enabled: Bool) async throws {
        guard !switchingIsolation, !quitting else { throw BridgeError(code: "conflict") }
        switchingIsolation = true; defer { switchingIsolation = false }
        setup?.close(); setup = nil
        let restore = try await runtime.setCodexIsolation(enabled)
        desktop?.codexIsolation = enabled
        do { try await startDesktop(initialPage: "models") }
        catch { throw BridgeError(code: "codex_isolation_restart_failed") }
        showCodexRestoreResult(restore)
    }
    private func startDesktop(initialPage: String = "chat") async throws {
        desktop?.onFirstDesktopPaint = nil
        await desktop?.stopCollector()
        try await runtime.stop()
        let config: CollectorConfig
        var startupWarnings: [String] = []
        guard !quitting else { return }
        do { config = try await runtime.start() }
        catch {
            // A broken execution/model configuration must not lock users out of their account and history.
            // The failed owned service has already stopped; setup starts neither a model nor a task.
            config = try await runtime.start(setup: true)
            startupWarnings.append("runtime_configuration_unavailable")
        }
        guard !quitting else { return }
        self.config = config
        var settings = try runtime.readSettings()
        settings.codexPath = runtime.activeCodexPath
        let resolvedSettings = settings
        // Rebuild the native transport when the owned service restarts; it retains server history.
        let window = DesktopWindow(config: config, location: try DesktopLocation(arguments: []), initialPage: initialPage, requiresLogin: true, startupWarnings: runtime.warnings.filter { $0 != "codex_missing" } + startupWarnings, updates: updates)
        window.codexCliProgress = runtime.codexCliProgress
        window.onMonitoring = { [runtime] incident in runtime.reportIncident(incident) }
        window.onDiagnosticSessionChanged = { [runtime] credential in runtime.updateDiagnosticSession(url: config.url, credential: credential) }
        window.onSettings = { [weak self] in Task { await self?.openSettings() } }
        window.storageDirectory = runtime.directory
        window.codexIsolation = resolvedSettings.isolatedCodexHome
        window.onApplyEmbeddingSettings = { [weak self] in
            guard let self, !self.switchingIsolation, !self.quitting else { throw BridgeError(code: "conflict") }
            self.switchingIsolation = true
            defer { self.switchingIsolation = false }
            try await self.startDesktop(initialPage: "memory-store")
        }
        window.onSetCodexIsolation = { [weak self] enabled in
            guard let self else { throw BridgeError(code: "unavailable") }
            try await self.setCodexIsolation(enabled)
        }
        window.onPreviewCodexArchive = { [runtime] in try await runtime.previewOldCodexThreads() }
        window.onConfirmCodexArchive = { [runtime] ids in try await runtime.archiveOldCodexThreads(ids) }
        window.onDetectHarnesses = { [runtime] in try await runtime.detectHarnesses() }
        window.onCodexAccountChange = { [runtime] mode, key, waitForActivation, current in
            try await runtime.changeCodexAccount(mode, key: key, waitForActivation: waitForActivation, stillCurrent: current)
        }
        window.onCancelCodexLogin = { [runtime] in runtime.cancelLogin() }
        window.onChooseCodexCli = { [runtime] path, waitForActivation in
            try await runtime.chooseCodex(path, waitForActivation: waitForActivation)
        }
        window.onCodexCliStatus = { [runtime] in try await runtime.codexCliStatus() }
        window.checkCodexConnection = runtime.usesManagedCodex
        window.onCheckCodexHealth = { [runtime] in try await runtime.runningCodexHealth() }
        window.onOnboardingCodexStatus = { [runtime] in
            let settings = try runtime.readSettings()
            let active = try await runtime.checkedRuntimeCodexPath()
            let path = active.isEmpty ? settings.codexPath : active
            let (issue, version, usingLocalAccount) = await runtime.inspectCodex(path, settings: settings)
            let state: String
            switch issue {
            case nil: state = "ready"
            case .missing?: state = "missing"
            case .loginRequired?: state = "login"
            default: state = "failed"
            }
            #if arch(arm64)
            let canInstall = true
            #else
            let canInstall = false
            #endif
            var status: [String: Any] = ["state": state, "detail": issue?.localizedDescription ?? "", "canInstall": canInstall]
            if let version {
                status["path"] = path
                status["version"] = version
                if !runtime.usesManagedCodex { status["signedIn"] = issue == nil }
            }
            if usingLocalAccount { status["usingLocalAccount"] = true }
            if version != nil, settings.isolatedCodexHome == true, !runtime.usesManagedCodex,
               let localAccountKey = try? await runtime.localCodexAccountKey() {
                status["localAccountKey"] = localAccountKey
                status["preferLocalAccount"] = settings.reuseLocalCodexLogin == nil
            }
            return status
        }
        window.onCheckCodexReady = { [runtime, weak window] in
            let settings = try runtime.readSettings()
            let path = try await runtime.checkedRuntimeCodexPath()
            let issue = await runtime.codexIssue(path, settings: settings)
            if let window, window.codexWarning != issue {
                window.codexWarning = issue
                window.publishCodexCliApplied()
            }
            return issue == nil
        }
        runtime.onCodexCliProgress = { [weak window] in window?.codexCliProgress = $0 }
        runtime.onCodexCliApplied = { [weak window] warning in
            window?.codexWarning = warning
            window?.publishCodexCliApplied()
        }
        window.onUpdateCodexCli = { [weak self] version, waitForActivation in
            guard let self, !self.quitting, self.codexUpdate == nil else { throw BridgeError(code: "conflict") }
            let update = Task { _ = try await self.runtime.installCodexCli(version: version, waitForActivation: waitForActivation) }
            self.codexUpdate = update
            defer { self.codexUpdate = nil }
            try await update.value
        }
        if !startupWarnings.contains("runtime_configuration_unavailable") {
            window.harnessSetupKinds = ["openclaw", "opencode"]
            window.onHarness = { [runtime] kind, credential, _ in
                try await runtime.connectHarness(kind, token: credential.token, agentId: credential.agentId)
            }
        }
        let previous = desktop
        desktop = window
        window.onStartupStorageProgress = { [weak self, weak window] frame in
            guard let self, let window, self.desktop === window, !self.quitting else { return }
            guard let frame else {
                if window.onLaunchContentReady != nil { self.updateStartupStatus(DesktopLanguage.startupTitle) }
                else { self.dismissStartupPanel() }
                return
            }
            let text: String
            let progress: StartupProgress
            switch frame["phase"] as? String {
            case "indexes":
                guard let completed = frame["completed"] as? Int, let total = frame["total"] as? Int, total > 0 else { return }
                text = frame["kind"] as? String == "events"
                    ? DesktopLanguage.startupEventIndexes(completed: completed, total: total)
                    : DesktopLanguage.startupChatIndexes(completed: completed, total: total)
                progress = .fraction(Double(completed) / Double(total))
            case "history":
                text = DesktopLanguage.startupChatHistory
                progress = .indeterminate
            default: return
            }
            if self.startupPanel == nil { self.showStartupPanel(onLaunch: false) }
            self.updateStartupStatus(text, progress: progress)
        }
        updates.canNotify = { [weak window] in window?.isUpdateWindowActive == true }
        if startupPanel != nil {
            window.onLaunchContentReady = { [weak self] in self?.revealStartupWindow($0) }
        }
        window.show()
        previous?.close()
        updates.windowOpened()
        runtime.onUnexpectedExit = { [weak self] in
            guard let self, !self.quitting else { return }
            self.present(InstalledError.message(DesktopLanguage.text("Runtime Service 已退出。请从「hi harness → 模型与连接设置」检查配置与日志后重新启动。", "The runtime service exited. Check settings and logs in hi harness → Models and Connections before restarting.")))
        }
    }
    private func present(_ error: Error) { let alert = NSAlert(); alert.messageText = "hi harness"; alert.informativeText = installedRuntimeMessage(error); alert.addButton(withTitle: DesktopLanguage.text("关闭", "Close")); alert.runModal() }
    func applicationDidBecomeActive(_ notification: Notification) {
        if !quitting, let startupPanel {
            startupYieldedFocus = false
            startupPanel.orderFrontRegardless()
        }
        if desktop?.isUpdateWindowActive == true { updates.windowOpened() }
    }
    @objc private func workspaceDidActivate(_ notification: Notification) {
        guard let startupPanel,
              let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return }
        startupYieldedFocus = true
        startupPanel.orderOut(nil)
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if let startupPanel {
            startupYieldedFocus = false
            startupPanel.orderFrontRegardless()
            return true
        }
        if let desktop { return desktop.applicationShouldHandleReopen(sender, hasVisibleWindows: flag) }
        setup?.show()
        return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        // 启动浮层失焦时会隐藏，主窗口或设置窗口仍在加载。
        startupPanel == nil && desktop == nil
    }
    private func prepareToQuit() async throws {
        NSApp.hide(nil)
        NSLog("hi harness quit: windows hidden before disconnect")
        updates.stop()
        dismissStartupPanel()
        desktop?.closeSync()
        runtime.cancelLogin()
        _ = await codexUpdate?.result
        await EgoLiteInstaller.shared.waitForInstallation()
        await desktop?.stopCollector()
        try await runtime.stop()
    }

    private func cancelLanguageRestart() {
        guard DesktopLanguage.cancelRestart() else { return }
        desktop?.notifyLanguageRestartFailed()
        setup?.notifyLanguageRestartFailed()
    }

    func restartForLanguage() async {
        guard !quitting else { cancelLanguageRestart(); return }
        quitting = true
        do {
            try await prepareToQuit()
        } catch {
            quitting = false
            NSApp.unhideWithoutActivation()
            updates.start()
            cancelLanguageRestart()
            present(error)
            return
        }
        // AppKit's deferred termination spins a nested run loop. Finish async cleanup first.
        readyToQuit = true
        NSApp.terminate(nil)
    }

    private func quitForUpdate() async throws {
        guard !quitting, !DesktopLanguage.restartPending else { throw BridgeError(code: "conflict") }
        quitting = true
        do { try await prepareToQuit() }
        catch {
            quitting = false
            NSApp.unhideWithoutActivation()
            updates.start()
            throw error
        }
        do { try updates.launchInstaller() }
        catch { updates.cancelInstall(error); present(error) }
        // AppKit can spin a nested run loop during terminateLater. Finish async work first.
        readyToQuit = true
        NSApp.terminate(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if readyToQuit { return .terminateNow }
        if quitting { return .terminateCancel }
        // Once startup cleanup and log draining are done, AppKit can exit synchronously.
        if setup == nil, desktop == nil, runtime.isStopped { return .terminateNow }
        quitting = true
        Task {
            do {
                try await prepareToQuit()
                sender.reply(toApplicationShouldTerminate: true)
            } catch {
                quitting = false
                NSApp.unhideWithoutActivation()
                updates.start()
                cancelLanguageRestart()
                present(error)
                sender.reply(toApplicationShouldTerminate: false)
            }
        }
        return .terminateLater
    }
}
