import Darwin
import AppKit
import Foundation
import os

struct InstalledSettings: Codable {
    struct Decision: Codable {
        var enabled: Bool; var provider: String; var endpoint: String; var model: String
        var tokenEnv: String; var headers: [String: String]?; var timeoutMs: Int?; var maxOutputTokens: Int?
    }
    var version: Int; var codexPath: String; var isolatedCodexHome: Bool?; var reuseLocalCodexLogin: Bool?; var localCodexAccountKey: String?; var firstRunSetupPending: Bool?; var decision: Decision
}
struct DesktopLaunchSettings: Decodable {
    let version: Int
    let firstRunSetupPending: Bool?
    let codexPath: String
}
struct DesktopDefaults: Decodable { let decision: InstalledSettings.Decision }
struct CodexArchiveResult: Decodable { let archived: Int; let unconfirmed: Int }
struct CodexRestoreResult: Decodable { let restored: Int?; let remaining: Int? }
private struct CodexRestoreResponse: Decodable { let codexRestore: CodexRestoreResult? }
struct RuntimeReady: Decodable {
    let nonce: String; let config: CollectorConfig; let warnings: [String]?
    let codexPath: String?; let canApplyCodex: Bool?; let workerPid: Int?
}
enum InstalledError: LocalizedError {
    case message(String, reason: StaticString? = nil)
    var errorDescription: String? { if case .message(let text, _) = self { return text }; return nil }
    var reason: StaticString? { if case .message(_, let reason) = self { return reason }; return nil }
}

enum CodexEnvironmentIssue: LocalizedError, Equatable {
    case missing, invalid, appServer, incomplete([String]), loginRequired

    var errorDescription: String? {
        switch self {
        case .missing: return DesktopLanguage.text("未找到 Codex CLI。请安装，或选择本机的 codex 可执行文件。", "Codex CLI was not found. Install it or choose a local Codex executable.")
        case .invalid: return DesktopLanguage.text("Codex CLI 无法启动。请更新，或选择另一个可执行文件。", "Could not start Codex CLI. Update it or choose another executable.")
        case .appServer: return DesktopLanguage.text("当前 Codex 无法启动 app-server，请更新 Codex CLI。", "Codex could not start app-server. Update Codex CLI.")
        case .incomplete: return DesktopLanguage.text("Codex 安装不完整，暂时无法使用。请修复后再试。", "The Codex installation is incomplete. Repair it and try again.")
        case .loginRequired: return DesktopLanguage.text("当前配置需要 ChatGPT 登录。请在「配置本机执行器」中检查登录状态。", "This configuration requires ChatGPT sign-in. Check your sign-in status in Configure local runtime.")
        }
    }
}

struct CodexCliProgress: Decodable {
    enum Phase: String, Decodable { case checking, downloading, verifying, installing, activating }
    let phase: Phase
    var receivedBytes: Int? = nil
    var totalBytes: Int? = nil

    var payload: [String: Any] {
        var result: [String: Any] = ["phase": phase.rawValue]
        if let receivedBytes, let totalBytes {
            result["receivedBytes"] = receivedBytes; result["totalBytes"] = totalBytes
        }
        return result
    }
}

// This process owns only the Runtime it launched. Developer services are never reused or stopped.
@MainActor final class BundledRuntime {
    let resources: URL
    let directory: URL
    private var child: Process?
    var isStopped: Bool { child == nil && runtimeLog == nil }
    private var lifetimePipe: Pipe?
    private var runtimeLog: RuntimeLog?
    private var loginProcess: Process?
    private(set) var port: String?
    private(set) var warnings: [String] = []
    var onUnexpectedExit: (() -> Void)?
    var onCodexCliApplied: ((CodexEnvironmentIssue?) -> Void)?
    var onCodexCliProgress: ((CodexCliProgress?) -> Void)?
    private(set) var codexCliProgress: CodexCliProgress? { didSet { onCodexCliProgress?(codexCliProgress) } }
    private var codexActivation: Task<Void, Never>?
    private var codexPreparation: Task<String?, Error>?
    private var launchNonce: String?
    private var stopping = false
    private var ready = false
    private var shellPath = ""
    private var codexPathInUse = ""
    private var codexChecks: [String: String] = [:]
    let usesManagedCodex: Bool

    init(resources: URL, directory: URL, usesManagedCodex: Bool = Bundle.main.object(forInfoDictionaryKey: "HHManagedCodex") as? Bool == true) {
        self.resources = resources; self.directory = directory; self.usesManagedCodex = usesManagedCodex
    }
    func distributedCodexVersion(_ path: String) -> String? {
        guard usesManagedCodex,
              path.hasPrefix(resources.appendingPathComponent("codex-cli").path + "/") ||
                path.hasPrefix(directory.appendingPathComponent("codex-cli").path + "/") ||
                path.hasPrefix(directory.appendingPathComponent("HH Helper/codex-cli").path + "/"),
              FileManager.default.isExecutableFile(atPath: path) else { return nil }
        let bin = URL(fileURLWithPath: path).deletingLastPathComponent()
        guard FileManager.default.isExecutableFile(atPath: bin.appendingPathComponent("codex-code-mode-host").path),
              let data = try? Data(contentsOf: bin.deletingLastPathComponent().appendingPathComponent("codex-package.json")),
              let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              manifest["target"] as? String == "aarch64-apple-darwin" else { return nil }
        return manifest["version"] as? String
    }

    var environment: [String: String] { Self.commandEnvironment(resources: resources, shellPath: shellPath) }
    static func commandEnvironment(resources: URL, shellPath: String) -> [String: String] {
        let original = ProcessInfo.processInfo.environment
        var env: [String: String] = [:]
        // Preserve OS/proxy configuration, not developer HH_*/API credentials or Node injection flags.
        for key in ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
            if let value = original[key] { env[key] = value }
        }
        env["HOME"] = FileManager.default.homeDirectoryForCurrentUser.path
        env["PATH"] = [resources.appendingPathComponent("bin").path, shellPath, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter { !$0.isEmpty }.joined(separator: ":")
        return env
    }
    func connectorCliStatus(tenant: String, account: String, refresh: Bool) async throws -> [String: String] {
        let input = try JSONSerialization.data(withJSONObject: ["tenantId": tenant, "accountId": account, "refresh": refresh])
        let data = try await host("connector-cli-status", input: input, timeoutSeconds: 50)
        return try JSONDecoder().decode([String: String].self, from: data)
    }

    func discoverCodex() async -> String? {
        let candidates = await discoverCodexCandidates()
        return await preferredCodex(in: candidates)
    }
    private func discoverCodexCandidates() async -> [String] {
        // The saved path is checked by start(); a fresh install prefers hi harness's complete bundle.
        var candidates: [String] = [resources.appendingPathComponent("codex-cli/bin/codex").path]
        do {
            let result = try await Self.command("/bin/zsh", ["-lic", "printf '__HH_PATH__%s\\n' \"$PATH\"; printf '__HH_CODEX__'; command -v codex"], env: environment, timeoutSeconds: 5)
            let lines = result.output.split(separator: "\n").map(String.init)
            if let line = lines.first(where: { $0.hasPrefix("__HH_PATH__") }) { shellPath = String(line.dropFirst(11)) }
            if let line = lines.first(where: { $0.hasPrefix("__HH_CODEX__/") }) {
                let path = String(line.dropFirst(12))
                candidates.append(path)
            }
        } catch { /* A shell lookup failure still permits an installed desktop CLI. */ }
        let standalone = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/codex").path
        candidates.append(standalone)
        candidates += (environment["PATH"] ?? "").split(separator: ":").filter { $0.hasPrefix("/") }.map { URL(fileURLWithPath: String($0)).appendingPathComponent("codex").path }
        let applications = [NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex"),
            URL(fileURLWithPath: "/Applications/ChatGPT.app"),
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/ChatGPT.app")]
        candidates += applications.compactMap { $0 }.compactMap { Self.embeddedCodex(in: $0) }
        var seen = Set<String>()
        return candidates.filter { seen.insert($0).inserted && FileManager.default.isExecutableFile(atPath: $0) }
    }
    func preferredCodex(in candidates: [String]) async -> String? {
        var seen: Set<String> = []
        var firstInstalled: String?
        for path in candidates where seen.insert(path).inserted && FileManager.default.isExecutableFile(atPath: path) {
            if firstInstalled == nil { firstInstalled = path }
            do {
                // A PATH entry can be an incomplete old installation. Login is checked later;
                // here an intact CLI remains selectable even when it still needs login.
                _ = try await checkCodex(path, isolated: true, includeLogin: !usesManagedCodex)
                return path
            } catch { /* Continue to the other installed candidates after a failed preflight. */ }
        }
        // Keep the installed path so setup can report its failure and offer repair.
        return firstInstalled
    }
    nonisolated static func embeddedCodex(in application: URL) -> String? {
        let path = application.appendingPathComponent("Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex").path
        return FileManager.default.isExecutableFile(atPath: path) ? path : nil
    }
    func decisionProviders() throws -> Any {
        let data = try Data(contentsOf: resources.appendingPathComponent("desktop-defaults.json"))
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any], let providers = value["decisionProviders"] as? [[String: Any]] else {
            throw InstalledError.message(DesktopLanguage.text("安装包缺少判断服务目录，请重新安装。", "The installer is missing decision service files. Reinstall hi harness."))
        }
        return providers
    }
    func detectHarnesses() async throws -> [String: Bool] {
        try JSONDecoder().decode([String: Bool].self, from: await host("detect-harnesses"))
    }
    private func runningRuntime() -> RuntimeReady? {
        guard ready, child?.isRunning == true, let launchNonce,
              let data = try? Data(contentsOf: directory.appendingPathComponent("desktop-ready.json")),
              let state = try? JSONDecoder().decode(RuntimeReady.self, from: data),
              state.nonce == launchNonce else { return nil }
        return state
    }
    func codexCliStatus() async throws -> Any {
        let running = runningRuntime()
        let data = try await host("codex-cli-status", input: JSONEncoder().encode(running?.codexPath ?? codexPathInUse))
        guard var status = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HarnessSetupError(code: "codex_update_failed")
        }
        status["canApplyCodex"] = running?.canApplyCodex == true
        status["browserLoginPending"] = loginProcess != nil
        return status
    }
    func runningCodexReady() async throws -> Bool {
        guard let path = runningRuntime()?.codexPath, !path.isEmpty else { return false }
        let settings = try readSettings()
        return await codexIssue(path, settings: settings) == nil
    }
    func runningCodexHealth() async throws -> Bool {
        guard let path = runningRuntime()?.codexPath, !path.isEmpty else { return false }
        if usesManagedCodex { return await codexIssue(path, settings: try readSettings()) == nil }
        return try await codexHelperFailures(path).isEmpty
    }
    private func codexHelperFailures(_ path: String) async throws -> [String] {
        try JSONDecoder().decode([String].self, from: await host("codex-cli-helpers", input: JSONEncoder().encode(path)))
    }
    func installCodexCli(version: String? = nil, setup: Bool = false, waitForActivation: Bool = false) async throws -> String {
        struct Result: Decodable { let path: String }
        struct RepairRequest: Encodable { let setup: Bool; let localCandidates: [String] }
        codexCliProgress = CodexCliProgress(phase: .checking)
        defer { codexCliProgress = nil }
        let command = version == nil ? "codex-cli-repair" : "codex-cli-update"
        let input: Data
        if let version {
            input = try JSONEncoder().encode(version)
        } else {
            let localCandidates = await discoverCodexCandidates()
            input = try JSONEncoder().encode(RepairRequest(setup: setup, localCandidates: localCandidates))
        }
        // Allow a download and cold-start verification on each source.
        let data = try await host(command, input: input, timeoutSeconds: 1_450, onOutputLine: { [weak self] line in
            if let progress = try? JSONDecoder().decode(CodexCliProgress.self, from: Data(line.utf8)) {
                self?.codexCliProgress = progress
            }
        })
        let path = try JSONDecoder().decode(Result.self, from: data).path
        if !setup {
            if waitForActivation { codexCliProgress = CodexCliProgress(phase: .activating) }
            try await activateCodex(path, repair: version == nil, waitForActivation: waitForActivation)
        }
        return path
    }
    private func activateCodex(_ path: String, repair: Bool, waitForActivation: Bool = false) async throws {
        guard let running = runningRuntime(), running.canApplyCodex == true,
              repair || running.codexPath != path, codexActivation == nil else {
            if waitForActivation { throw HarnessSetupError(code: "codex_activation_failed") }
            return
        }
        let request = try JSONSerialization.data(withJSONObject: ["kind": "apply_codex_cli", "repair": repair])
        try await writeCommand(request + Data([10]))
        let deadline = ContinuousClock.now + .seconds(60)
        let activation = Task { [weak self] in
            defer { self?.codexActivation = nil }
            while !Task.isCancelled, let self, self.child?.isRunning == true {
                if waitForActivation && ContinuousClock.now >= deadline { return }
                if let state = self.runningRuntime(), state.codexPath == path, state.workerPid != running.workerPid {
                    let settings = try? self.readSettings()
                    let issue = if let settings { await self.codexIssue(path, settings: settings) }
                                else { CodexEnvironmentIssue.invalid }
                    if !Task.isCancelled { self.onCodexCliApplied?(issue) }
                    return
                }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
        codexActivation = activation
        if waitForActivation {
            await activation.value
            guard let state = runningRuntime(), state.codexPath == path, state.workerPid != running.workerPid else {
                throw HarnessSetupError(code: "codex_activation_failed")
            }
        }
    }

    func decisionDefaults() throws -> InstalledSettings.Decision {
        try JSONDecoder().decode(DesktopDefaults.self, from: Data(contentsOf: resources.appendingPathComponent("desktop-defaults.json"))).decision
    }
    private func codexEnvironment(isolated: Bool) -> [String: String] {
        var env = environment
        if isolated { env["CODEX_HOME"] = directory.appendingPathComponent("codex-home").path }
        return env
    }
    func checkCodex(_ path: String, isolated: Bool, includeLogin: Bool = true) async throws -> (version: String, loginStatus: String?) {
        guard path.hasPrefix("/"), FileManager.default.fileExists(atPath: path) else {
            throw CodexEnvironmentIssue.missing
        }
        guard FileManager.default.isExecutableFile(atPath: path) else { throw CodexEnvironmentIssue.invalid }
        if !includeLogin {
            if let version = distributedCodexVersion(path) { return ("codex-cli " + version, nil) }
            if let version = codexChecks[path] { return (version, nil) }
        }
        var env = codexEnvironment(isolated: isolated)
        let bin = URL(fileURLWithPath: path).deletingLastPathComponent()
        env["PATH"] = bin.path + ":" + (env["PATH"] ?? "")
        let version = try await Self.command(path, ["--version"], env: env, timeoutSeconds: 5)
        guard version.code == 0, let line = version.output.split(separator: "\n").first(where: {
            $0.range(of: #"^codex-cli \d+\.\d+\.\d+(-[\w.-]+)?\s*$"#, options: .regularExpression) != nil
        }) else {
            throw CodexEnvironmentIssue.invalid
        }
        let server = try await Self.command(path, ["app-server", "--help"], env: env, timeoutSeconds: 5)
        guard server.code == 0 else { throw CodexEnvironmentIssue.appServer }
        let failures = try await codexHelperFailures(path)
        if !failures.isEmpty { throw CodexEnvironmentIssue.incomplete(failures) }
        codexChecks[path] = String(line)
        if !includeLogin { return (String(line), nil) }
        let input = try JSONSerialization.data(withJSONObject: ["path": path, "isolated": isolated])
        let data = try await host("codex-cli-login-status", input: input)
        return (String(line), try JSONDecoder().decode(String.self, from: data))
    }
    func login(_ path: String, isolated: Bool, stagingHome: URL? = nil) async throws {
        guard loginProcess == nil else { throw HarnessSetupError(code: "conflict") }
        let process = Process(); process.executableURL = URL(fileURLWithPath: path)
        process.arguments = stagingHome == nil ? ["login"] : ["-c", "cli_auth_credentials_store=\"file\"", "login"]
        var env = codexEnvironment(isolated: isolated)
        if let stagingHome { env["CODEX_HOME"] = stagingHome.path }
        process.environment = env
        process.currentDirectoryURL = directory
        // OAuth URLs and authorization codes must not enter product logs.
        process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        loginProcess = process
        defer { loginProcess = nil }
        try process.run()
        while process.isRunning { try await Task.sleep(nanoseconds: 250_000_000) }
        guard process.terminationStatus == 0 else {
            throw InstalledError.message(isolated ? DesktopLanguage.text("登录未完成，请在 hi harness 中重试。", "Sign-in did not finish. Try again in hi harness.") : DesktopLanguage.text("登录未完成。可重试，或先在终端运行 codex login，返回 hi harness 后会自动检查。", "Sign-in did not finish. Try again or run codex login, then return to hi harness so it can check."))
        }
    }
    func changeCodexAccount(_ mode: String, key: String?, waitForActivation: Bool, stillCurrent: () -> Bool) async throws {
        guard try readSettings().isolatedCodexHome == true, let running = runningRuntime(),
              running.canApplyCodex == true, let path = running.codexPath, !path.isEmpty,
              codexActivation == nil else { throw HarnessSetupError(code: "unavailable") }
        let pending = directory.appendingPathComponent("codex-account-change.json")
        guard !FileManager.default.fileExists(atPath: pending.path) else { throw HarnessSetupError(code: "conflict") }
        var request = ["mode": mode]
        switch mode {
        case "local":
            guard let key else { throw HarnessSetupError(code: "invalid_request") }
            request["key"] = key
        case "browser":
            let home = directory.resolvingSymlinksInPath().appendingPathComponent("codex-browser-login")
            guard home.resolvingSymlinksInPath().standardizedFileURL == home.standardizedFileURL else { throw HarnessSetupError(code: "invalid_request") }
            try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let auth = home.appendingPathComponent("auth.json")
            if FileManager.default.fileExists(atPath: auth.path) { try FileManager.default.removeItem(at: auth) }
            do {
                try await login(path, isolated: true, stagingHome: home)
                guard FileManager.default.fileExists(atPath: auth.path), stillCurrent() else { throw HarnessSetupError(code: "identity_changed") }
            } catch {
                if FileManager.default.fileExists(atPath: auth.path) { try FileManager.default.removeItem(at: auth) }
                throw error
            }
        case "logout": break
        default: throw HarnessSetupError(code: "invalid_request")
        }
        guard stillCurrent() else { throw HarnessSetupError(code: "identity_changed") }
        _ = try await host("queue-codex-account", input: JSONEncoder().encode(request))
        try await activateCodex(path, repair: true, waitForActivation: waitForActivation)
    }

    func chooseCodex(_ path: String, waitForActivation: Bool) async throws {
        guard codexActivation == nil else { throw HarnessSetupError(code: "conflict") }
        _ = try await checkCodex(path, isolated: true, includeLogin: false)
        _ = try await host("select-codex-cli", input: JSONEncoder().encode(path))
        if activeCodexPath != path {
            try await activateCodex(path, repair: false, waitForActivation: waitForActivation)
        }
    }
    func cancelLogin() { if let loginProcess, loginProcess.isRunning { loginProcess.terminate() } }
    func localCodexAccountKey() async throws -> String? {
        struct Status: Decodable { let localAccountKey: String? }
        return try JSONDecoder().decode(Status.self, from: await host("codex-auth-status")).localAccountKey
    }
    func canReuseCodexLogin() async throws -> Bool {
        try await localCodexAccountKey() != nil
    }
    private var settingsFile: URL { directory.appendingPathComponent("desktop-settings.json") }

    func launchSettings() throws -> DesktopLaunchSettings? {
        let data: Data
        do { data = try Data(contentsOf: settingsFile) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
        // The worker owns validation. Let the setup boot report invalid settings with field paths.
        guard let settings = try? JSONDecoder().decode(DesktopLaunchSettings.self, from: data),
              settings.version == 1 || settings.version == 2 else { return nil }
        return settings
    }

    func readSettings() throws -> InstalledSettings {
        try JSONDecoder().decode(InstalledSettings.self, from: Data(contentsOf: settingsFile))
    }
    func codexIssue(_ path: String, settings: InstalledSettings) async -> CodexEnvironmentIssue? {
        await inspectCodex(path, settings: settings).issue
    }
    func inspectCodex(_ path: String, settings: InstalledSettings) async -> (issue: CodexEnvironmentIssue?, version: String?, usingLocalAccount: Bool) {
        do {
            let (version, loginStatus) = try await checkCodex(path, isolated: settings.isolatedCodexHome == true, includeLogin: !usesManagedCodex)
            if usesManagedCodex { return (nil, version, false) }
            if settings.isolatedCodexHome == true, settings.reuseLocalCodexLogin == true {
                if let key = try? await localCodexAccountKey(),
                   settings.localCodexAccountKey == nil || settings.localCodexAccountKey == key {
                    return (nil, version, true)
                }
                return (.loginRequired, version, false)
            }
            return (loginStatus == "chatgpt" ? nil : .loginRequired, version, false)
        } catch let issue as CodexEnvironmentIssue { return (issue, nil, false) }
        catch { return (.invalid, nil, false) }
    }
    var activeCodexPath: String { runningRuntime()?.codexPath ?? "" }

    func previewOldCodexThreads() async throws -> [String] {
        struct Preview: Decodable { let ids: [String] }
        let data = try await host("codex-archive-preview")
        return try JSONDecoder().decode(Preview.self, from: data).ids
    }
    func archiveOldCodexThreads(_ ids: [String]) async throws -> CodexArchiveResult {
        let data = try await host("codex-archive-confirm", input: JSONEncoder().encode(ids), timeoutSeconds: 120)
        return try JSONDecoder().decode(CodexArchiveResult.self, from: data)
    }
    func save(_ settings: InstalledSettings, token: String, completeFirstRun: Bool = false) async throws -> CodexRestoreResult? {
        var value: [String: Any] = ["settings": try JSONSerialization.jsonObject(with: JSONEncoder().encode(settings))]
        if !token.isEmpty { value["token"] = token }
        if completeFirstRun { value["completeFirstRun"] = true }
        let data = try await host("configure", input: JSONSerialization.data(withJSONObject: value), timeoutSeconds: 120)
        return try JSONDecoder().decode(CodexRestoreResponse.self, from: data).codexRestore
    }
    func setCodexIsolation(_ enabled: Bool) async throws -> CodexRestoreResult? {
        let data = try await host("set-codex-isolation", input: JSONEncoder().encode(enabled), timeoutSeconds: 120)
        return try JSONDecoder().decode(CodexRestoreResponse.self, from: data).codexRestore
    }
    private func host(_ command: String, input: Data? = nil, timeoutSeconds: Int = 40, onLaunch: (@MainActor () -> Void)? = nil, onOutputLine: (@MainActor (String) -> Void)? = nil) async throws -> Data {
        let args = [resources.appendingPathComponent("app/dist/desktop.js").path, command, directory.path, resources.path]
        let result = try await Self.command(resources.appendingPathComponent("bin/node").path, args,
            env: environment, input: input, mergeError: false, timeoutSeconds: timeoutSeconds, onLaunch: onLaunch, onOutputLine: onOutputLine)
        guard result.code == 0 else {
            if result.output.contains("desktop_decision_token_required") {
                throw InstalledError.message(DesktopLanguage.text("请填写当前判断模型的 Token；切换服务后需要重新填写。", "Enter a token for the current decision model. Enter it again after changing services."))
            }
            if result.output.contains("desktop_channel_configuration_invalid") {
                throw InstalledError.message(DesktopLanguage.text("本机渠道配置格式无效，请检查已安装渠道的配置后重试。", "The local channel configuration is invalid. Check your installed channel settings and try again."))
            }
            if command == "codex-cli-bootstrap" {
                if result.output.contains("desktop_codex_download_failed") {
                    throw InstalledError.message(DesktopLanguage.codexStartupDownloadFailed)
                }
                if result.output.contains("desktop_codex_update_integrity") {
                    throw InstalledError.message(DesktopLanguage.codexStartupIntegrityFailed)
                }
                throw InstalledError.message(DesktopLanguage.codexStartupInstallFailed)
            }
            if command == "codex-cli-update" || command == "codex-cli-repair" {
                throw HarnessSetupError.codexUpdate(result.output)
            }
            if command.hasPrefix("codex-archive-") {
                throw InstalledError.message(DesktopLanguage.text("未能确认旧会话的处理结果，请重新查看归档数量。", "The result for older sessions is unconfirmed. Check the archive count again."))
            }
            throw InstalledError.message(DesktopLanguage.text("配置未保存。请检查配置格式、模型地址与本地凭据文件；已保存的数据不会被清空。", "Could not save configuration. Check its format, the model URL, and local credentials. Existing data is still saved."))
        }
        return Data(result.output.utf8)
    }
    func prepareCodexDistribution() async throws -> String? {
        let hasDistribution = FileManager.default.fileExists(atPath: resources.appendingPathComponent("codex-distribution.json").path)
        let helperRoot = directory.appendingPathComponent("HH Helper/codex-cli")
        guard hasDistribution || (usesManagedCodex && FileManager.default.fileExists(atPath: helperRoot.path)) else { return nil }
        if usesManagedCodex, !hasDistribution {
            let settings = try readSettings()
            if distributedCodexVersion(settings.codexPath) != nil { return settings.codexPath }
        }
        struct Distribution: Decodable {
            let mode: String
        }
        let metadata = resources.appendingPathComponent("codex-distribution.json")
        let distribution = hasDistribution ? try JSONDecoder().decode(Distribution.self, from: Data(contentsOf: metadata)) : nil
        // Download-configured distributions are installed only after an explicit action.
        guard distribution?.mode != "download" else { return nil }
        if let codexPreparation { return try await codexPreparation.value }
        let pending = Task { @MainActor [self] () throws -> String? in
            struct BootstrapResult: Decodable { let path: String? }
            codexCliProgress = CodexCliProgress(phase: .checking)
            defer { codexCliProgress = nil }
            let data = try await host("codex-cli-bootstrap", input: JSONEncoder().encode([String]()), timeoutSeconds: 240, onOutputLine: { [weak self] line in
                if let progress = try? JSONDecoder().decode(CodexCliProgress.self, from: Data(line.utf8)) {
                    self?.codexCliProgress = progress
                }
            })
            return try JSONDecoder().decode(BootstrapResult.self, from: data).path
        }
        codexPreparation = pending
        defer { codexPreparation = nil }
        return try await pending.value
    }
    func start(setup: Bool = false) async throws -> CollectorConfig {
        guard child == nil else { throw InstalledError.message(DesktopLanguage.text("Runtime Service 已启动。", "The runtime service is already running.")) }
        // The worker prepares settings, but its cwd and log directory must exist before launch.
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        if !setup { codexPathInUse = try launchSettings()?.codexPath ?? "" }
        stopping = false
        ready = false
        let nonce = UUID().uuidString
        let process = Process(); process.executableURL = resources.appendingPathComponent("bin/node")
        process.arguments = [resources.appendingPathComponent("app/dist/desktop.js").path, setup ? "serve-setup" : "serve", directory.path, resources.path, nonce] + (port.map { [$0] } ?? [])
        process.environment = environment; process.currentDirectoryURL = directory
        let log: RuntimeLog
        do { log = try await Task.detached { [directory] in try RuntimeLog(directory: directory) }.value }
        catch { throw InstalledError.message(DesktopLanguage.text("无法打开 Runtime 日志。", "Could not open the runtime log."), reason: "runtime_log_unwritable") }
        runtimeLog = log
        let lifetime = Pipe()
        process.standardOutput = log.output; process.standardError = log.output; process.standardInput = lifetime
        process.terminationHandler = { [weak self] _ in Task { @MainActor [weak self] in
            guard let self, !self.stopping, self.ready else { return }
            self.onUnexpectedExit?()
        } }
        lifetimePipe = lifetime
        do {
            try process.run(); child = process
            for _ in 0..<360 {
                guard process.isRunning else {
                    if process.terminationStatus == 75 {
                        throw InstalledError.message(DesktopLanguage.text("hi harness 数据仍被另一个运行中的实例占用，请先退出该实例再重试。账号和历史数据已保留。", "Another hi harness instance is using this data. Quit it and try again. Your accounts and history are still saved."), reason: "runtime_storage_busy")
                    }
                    throw InstalledError.message(DesktopLanguage.text("Runtime Service 启动失败，请打开运行日志查看原因。", "The runtime service could not start. Open the runtime log for details."), reason: "runtime_startup_process_exited")
                }
                let file = directory.appendingPathComponent("desktop-ready.json")
                if FileManager.default.fileExists(atPath: file.path) {
                    let ready = try JSONDecoder().decode(RuntimeReady.self, from: Data(contentsOf: file))
                    if ready.nonce == nonce {
                        try CollectorApp.validate(ready.config)
                        port = URL(string: ready.config.url)?.port.map(String.init)
                        warnings = ready.warnings ?? []
                        launchNonce = nonce
                        self.ready = true
                        let identity = DesktopIdentity(config: ready.config, requiresLogin: true)
                        updateDiagnosticSession(url: ready.config.url, credential: try? identity.current())
                        return ready.config
                    }
                }
                try await Task.sleep(nanoseconds: 250_000_000)
            }
            throw InstalledError.message(DesktopLanguage.text("Runtime Service 启动超过 90 秒，请打开运行日志查看原因。", "The runtime service took longer than 90 seconds to start. Open the runtime log for details."), reason: "runtime_ready_timeout")
        } catch { try await stop(); throw error }
    }
    private let commandQueue = DispatchQueue(label: "hh.runtime.commands", qos: .utility)
    /// 凭据只经原生私有管道交给采集进程，登出也按相同顺序撤销。
    func updateDiagnosticSession(url: String, credential: DesktopCredential?) {
        guard child?.isRunning == true, let handle = lifetimePipe?.fileHandleForWriting else { return }
        var session = ["url": url]
        if let credential {
            session["agentId"] = credential.agentId
            session["token"] = credential.token
        }
        guard let bytes = try? JSONEncoder().encode(session) else { return }
        let command = Data("hh.diagnostic-session ".utf8) + bytes + Data([10])
        commandQueue.async {
            if fcntl(handle.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 { try? handle.write(contentsOf: command) }
        }
    }
    private var incidentPending = false
    private func writeCommand(_ data: Data) async throws {
        guard let handle = lifetimePipe?.fileHandleForWriting else { throw HarnessSetupError(code: "harness_unavailable") }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            commandQueue.async {
                do { try handle.write(contentsOf: data); continuation.resume() }
                catch { continuation.resume(throwing: error) }
            }
        }
    }
    func reportIncident(_ incident: [String: Any]) {
        guard !incidentPending, child?.isRunning == true, let lifetimePipe, let bytes = try? JSONSerialization.data(withJSONObject: incident), bytes.count < 8192 else { return }
        var line = bytes; line.append(10)
        let data = line
        let handle = lifetimePipe.fileHandleForWriting
        incidentPending = true
        commandQueue.async { [weak self] in
            if fcntl(handle.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 { try? handle.write(contentsOf: data) }
            Task { @MainActor [weak self] in self?.incidentPending = false }
        }
    }
    func connectHarness(_ kind: String, token: String, agentId: String, attemptId: UUID = UUID()) async throws -> [String: Any] {
        guard ready, let child, lifetimePipe != nil else {
            throw HarnessSetupError(code: "harness_unavailable")
        }
        let id = attemptId.uuidString.lowercased()
        let reply = directory.appendingPathComponent("collector/harness-\(id).json")
        let command: [String: Any] = [
            "id": id, "kind": kind, "token": token, "agentId": agentId
        ]
        var data = try JSONSerialization.data(withJSONObject: command)
        data.append(10)
        try await writeCommand(data)
        defer { try? FileManager.default.removeItem(at: reply) }
        for _ in 0..<2400 {
            guard child.isRunning else { throw HarnessSetupError(code: "harness_unavailable") }
            if let bytes = try? Data(contentsOf: reply) {
                guard let result = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else { throw HarnessSetupError(code: "native_reply_invalid") }
                if let error = result["error"] as? String { throw HarnessSetupError(code: error) }
                return result
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        throw HarnessSetupError(code: "harness_connect_timeout")
    }
    func stop() async throws {
        cancelLogin(); stopping = true; ready = false
        codexActivation?.cancel(); codexActivation = nil; launchNonce = nil
        // Ask only the owned Node host to stop. Process.terminate() can also signal
        // its Codex descendants before Runtime has finished closing their sessions.
        let writer = lifetimePipe?.fileHandleForWriting
        let log = runtimeLog
        lifetimePipe = nil
        // Close after pending writes, while the child's shutdown deadline is running.
        let closePipe = Task {
            guard let writer else { return }
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                commandQueue.async { done.resume(with: Result { try writer.close() }) }
            }
        }
        if let process = child, process.isRunning {
            // The independent supervisor gives the Runtime 10 seconds to drain, then reaps its group.
            for _ in 0..<60 {
                if !process.isRunning { break }
                try await Task.sleep(nanoseconds: 250_000_000)
            }
            guard !process.isRunning else { throw InstalledError.message(DesktopLanguage.text("Runtime 仍在停止执行，请稍后再退出，避免重复派发操作。", "The runtime is still shutting down. Wait before quitting again to avoid dispatching the same operation twice."), reason: "runtime_stop_timeout") }
        }
        try await closePipe.value
        await log?.finish()
        if runtimeLog === log {
            runtimeLog = nil
            child = nil
        }
    }
    nonisolated static func command(_ executable: String, _ args: [String], env: [String: String], input: Data? = nil, mergeError: Bool = true, cancellable: Bool = false, timeoutSeconds: Int = 40, onLaunch: (@MainActor () -> Void)? = nil, onOutputLine: (@MainActor (String) -> Void)? = nil) async throws -> (code: Int32, output: String, timedOut: Bool) {
        let process = Process()
        @Sendable func interrupt() {
            guard process.isRunning else { return }
            let pid = process.processIdentifier
            kill(getpgid(pid) == pid ? -pid : pid, SIGTERM)
            DispatchQueue.global().asyncAfter(deadline: .now() + 1) {
                guard process.isRunning else { return }
                kill(getpgid(pid) == pid ? -pid : pid, SIGKILL)
            }
        }
        let worker = Task.detached {
            try Task.checkCancellation()
            process.executableURL = URL(fileURLWithPath: executable); process.arguments = args; process.environment = env
            let output = Pipe(); process.standardOutput = output
            // Small command responses contain no auth secrets; errors stay separate from the JSON protocol.
            process.standardError = mergeError ? output : FileHandle.nullDevice
            let source = Pipe(); process.standardInput = source
            try process.run()
            if let onLaunch { await onLaunch() }
            if Task.isCancelled { interrupt() }
            let timedOut = OSAllocatedUnfairLock(initialState: false)
            let timeout = DispatchWorkItem {
                guard process.isRunning else { return }
                let pid = process.processIdentifier
                timedOut.withLock { $0 = kill(getpgid(pid) == pid ? -pid : pid, SIGKILL) == 0 }
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(timeoutSeconds), execute: timeout)
            if let input { try source.fileHandleForWriting.write(contentsOf: input) }
            try source.fileHandleForWriting.close()
            let handle = output.fileHandleForReading
            let result: String
            if let onOutputLine {
                var pending = Data()
                var lastLine = ""
                while true {
                    let chunk = handle.availableData
                    if chunk.isEmpty { break }
                    pending.append(chunk)
                    while let end = pending.firstIndex(of: 10) {
                        lastLine = String(decoding: pending[..<end], as: UTF8.self)
                        pending.removeSubrange(...end)
                        await onOutputLine(lastLine)
                    }
                }
                result = lastLine
            } else {
                result = String(decoding: handle.readDataToEndOfFile(), as: UTF8.self)
            }
            process.waitUntilExit(); timeout.cancel()
            return (process.terminationStatus, result, timedOut.withLock { $0 })
        }
        if !cancellable { return try await worker.value }
        return try await withTaskCancellationHandler {
            let result = try await worker.value
            try Task.checkCancellation()
            return result
        } onCancel: {
            worker.cancel()
            interrupt()
        }
    }
}

struct HarnessSetupError: Error {
    let code: String

    static func codexUpdate(_ output: String) -> Self {
        let codes = ["codex_release_changed", "codex_release_unavailable", "codex_update_configuration_changed",
                     "codex_download_failed", "codex_update_integrity", "codex_repair_required"]
        return Self(code: codes.first { output.contains("desktop_" + $0) } ?? "codex_update_failed")
    }
}
