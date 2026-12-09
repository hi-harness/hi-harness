import Foundation

private final class ReleaseProtocol: URLProtocol {
    static var suspended = false
    static var started = 0
    static var respond: (URLRequest) throws -> (Int, [String: String], Data) = { _ in (200, [:], Data("{}".utf8)) }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.started += 1
        if Self.suspended { return }
        do {
            precondition(request.value(forHTTPHeaderField: "Authorization") == nil)
            precondition(request.value(forHTTPHeaderField: "PRIVATE-TOKEN") == nil)
            precondition(request.value(forHTTPHeaderField: "Cookie") == nil)
            precondition(!request.httpShouldHandleCookies)
            let (status, headers, data) = try Self.respond(request)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data); client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

@main struct UpdateTests {
    @MainActor static func main() async throws {
        let config = DesktopReleaseConfig(version: "0.1.7", build: 7, manifestURL: URL(string: "https://updates.example.test/latest")!)
        let checker = DesktopReleaseChecker(config: config)
        var preview = DesktopReleaseConfig(version: "0.2.4", build: 32, manifestURL: nil, previewVersion: "0.2.4-prod.20261109.1")
        let previewResult = try await DesktopReleaseChecker(config: preview).check()
        precondition(previewResult.state == "production_preview" && previewResult.currentVersion == preview.previewVersion)
        for invalid in ["0.2.5-prod.20261109.1", "0.2.4-sit.20261109.1"] {
            preview.previewVersion = invalid
            do { _ = try await DesktopReleaseChecker(config: preview).check(); fatalError("Expected invalid preview rejection") }
            catch { precondition((error as? ReleaseCheckError) == .invalidConfiguration) }
        }
        preview.previewVersion = "0.2.4-prod.20261109.1"
        preview.testVersion = "0.2.4-sit.20261109.1"
        do { _ = try await DesktopReleaseChecker(config: preview).check(); fatalError("Expected mixed environment rejection") }
        catch { precondition((error as? ReleaseCheckError) == .invalidConfiguration) }
        preview.testVersion = nil; preview.previewVersion = nil
        do { _ = try await DesktopReleaseChecker(config: preview).check(); fatalError("Expected missing production manifest rejection") }
        catch { precondition((error as? ReleaseCheckError) == .invalidConfiguration) }
        var testConfig = config
        testConfig.testVersion = "0.1.7-sit.20261105.1"
        let testResult = try await DesktopReleaseChecker(config: testConfig).check()
        precondition(testResult.state == "test_build" && testResult.currentVersion == testConfig.testVersion)
        let standalone = DesktopReleaseConfig(version: testConfig.version, build: testConfig.build, manifestURL: nil, testVersion: testConfig.testVersion)
        let standaloneResult = try await DesktopReleaseChecker(config: standalone).check()
        precondition(standaloneResult.state == "test_build" && standaloneResult.currentVersion == testConfig.testVersion)
        testConfig.testVersion = "0.1.9-sit.20261105.1"
        do { _ = try await DesktopReleaseChecker(config: testConfig).check(); fatalError("Expected mismatched test version rejection") }
        catch { precondition((error as? ReleaseCheckError) == .invalidConfiguration) }
        func release(_ version: String) -> [String: Any] {
            ["version": version, "tag": "v" + version, "url": "https://cdn.example.test/HH-\(version)-arm64.dmg",
             "sha256": String(repeating: "a", count: 64), "size": 95244071, "notes": "更新说明", "publishedAt": "2026-11-04T10:00:00.123Z"]
        }
        func data(_ release: [String: Any]?) throws -> Data { try JSONSerialization.data(withJSONObject: ["release": release as Any? ?? NSNull()]) }
        func expect(_ condition: Bool) { precondition(condition) }
        func state(_ version: String) throws -> String { try checker.evaluate(data(release(version))).state }
        expect(try checker.evaluate(data(nil)).state == "no_release")
        expect(try state("0.1.7") == "up_to_date")
        expect(try state("0.1.6") == "up_to_date") // recommending an older package does not force downgrade
        expect(try state("0.1.10") == "update_available")
        for current in ["0.2.11", "0.2.11-dev", "0.2.11-dev3", "0.2.11-dev-abcdef01"] {
            let config = DesktopReleaseConfig(version: current, build: 29, manifestURL: config.manifestURL)
            let checker = DesktopReleaseChecker(config: config)
            let matching = try checker.evaluate(data(release("0.2.11")))
            expect(matching.currentVersion == current)
            expect(matching.state == (current == "0.2.11" ? "up_to_date" : "update_available"))
            expect(try checker.evaluate(data(release("0.2.10"))).state == "up_to_date")
            expect(try checker.evaluate(data(release("0.2.12"))).state == "update_available")
        }
        let update = try checker.evaluate(data(release("0.2.0")))
        precondition(update.downloadURL!.absoluteString == "https://cdn.example.test/HH-0.2.0-arm64.dmg")
        precondition(update.notes == "更新说明")
        func expectInvalid(_ value: Data) {
            do { _ = try checker.evaluate(value); fatalError("Expected invalid response") }
            catch { precondition((error as? ReleaseCheckError) == .invalidResponse) }
        }
        for (key, value) in [("version", "01.2.3"), ("version", "1.2.3-rc.1"), ("version", "0.2.11-dev3"), ("sha256", "bad"),
                             ("url", "http://cdn.example.test/a.dmg"), ("url", "file:///tmp/a.dmg"),
                             ("url", "https://user:secret@cdn.example.test/a.dmg"), ("url", "https://cdn.example.test/source.zip"),
                             ("publishedAt", "broken")] {
            var invalid = release("0.2.0"); invalid[key] = value; expectInvalid(try data(invalid))
        }
        var negative = release("0.2.0"); negative["size"] = -1; expectInvalid(try data(negative))
        expectInvalid(Data("{}".utf8)); expectInvalid(Data("<html>SSO</html>".utf8))
        let sessionConfig = URLSessionConfiguration.ephemeral; sessionConfig.protocolClasses = [ReleaseProtocol.self]
        let session = URLSession(configuration: sessionConfig); defer { session.invalidateAndCancel() }
        ReleaseProtocol.respond = { request in
            precondition(request.url == config.manifestURL)
            return (200, ["Content-Type": "application/json"], try data(release("0.2.0")))
        }
        expect(try await checker.check(session: session).state == "update_available")
        // The real distribution config must query its endpoint instead of entering a test/preview skip path.
        let packaged = try JSONDecoder().decode(DesktopReleaseConfig.self, from: Data(contentsOf: URL(fileURLWithPath: ProcessInfo.processInfo.environment["HH_TEST_RELEASE_CONFIG"] ?? "config/desktop-release.json")))
        precondition(packaged.testVersion == nil && packaged.previewVersion == nil)
        if let repository = packaged.githubReleaseRepository {
            let github = GitHubReleaseUpdate(repository: repository, currentVersion: "0.3.23")
            let tag = "v0.3.24"
            let name = "HH-Public-0.3.24-arm64.dmg"
            let url = URL(string: "https://github.com/\(repository)/releases/download/\(tag)/\(name)")!
            let asset: [String: Any] = ["name": name, "state": "uploaded", "browser_download_url": url.absoluteString,
                "digest": "sha256:" + String(repeating: "a", count: 64), "size": 8]
            func githubData(_ assets: [[String: Any]], prerelease: Bool = false) throws -> Data {
                try JSONSerialization.data(withJSONObject: ["tag_name": tag, "draft": false, "prerelease": prerelease,
                    "body": "Release notes", "assets": assets])
            }
            let fixture = try githubData([asset])
            let matched = try github.evaluate(fixture, architectures: ["arm64", "universal"])
            expect(matched.state == "update_available" && matched.downloadURL == url && matched.size == 8)
            expect(try github.evaluate(fixture, architectures: ["universal"]).state == "no_compatible_asset")
            let publicName = "hi-harness-0.3.24-universal.dmg"
            let publicURL = URL(string: "https://github.com/\(repository)/releases/download/\(tag)/\(publicName)")!
            var publicAsset = asset
            publicAsset["name"] = publicName
            publicAsset["browser_download_url"] = publicURL.absoluteString
            let publicFixture = try githubData([publicAsset])
            for architectures in [["arm64", "universal"], ["universal"]] {
                let publicUpdate = try github.evaluate(publicFixture, architectures: architectures)
                expect(publicUpdate.state == "update_available" && publicUpdate.downloadURL == publicURL)
            }
            expect(try GitHubReleaseUpdate(repository: repository, currentVersion: "0.3.25")
                .evaluate(fixture, architectures: ["arm64"]).state == "up_to_date")
            for invalid in [try githubData([asset], prerelease: true),
                            try githubData([asset.merging(["digest": "bad"], uniquingKeysWith: { _, next in next })]),
                            try githubData([asset.merging(["browser_download_url": "https://example.test/installer.dmg"], uniquingKeysWith: { _, next in next })])] {
                do { _ = try github.evaluate(invalid, architectures: ["arm64"]); fatalError("Expected invalid release rejection") }
                catch { expect(error as? ReleaseCheckError == .invalidResponse) }
            }
            expect(!GitHubReleaseUpdate.allowsDownload(URL(string: "https://github.com.example.test/file")!))
            expect(GitHubReleaseUpdate.allowsDownload(URL(string: "https://release-assets.githubusercontent.com/file")!))
            ReleaseProtocol.respond = { request in
                precondition(request.url?.absoluteString == "https://api.github.com/repos/\(repository)/releases/latest")
                precondition(request.value(forHTTPHeaderField: "Accept") == "application/vnd.github+json")
                return (404, ["Content-Type": "application/json"], Data())
            }
            expect(try await DesktopReleaseChecker(config: packaged).check(session: session).state == "no_release")
        } else {
            ReleaseProtocol.respond = { request in
                precondition(packaged.manualUpdates != true && request.url == packaged.manifestURL)
                return (200, ["Content-Type": "application/json"], try data(nil))
            }
            expect(try await DesktopReleaseChecker(config: packaged).check(session: session).state == (packaged.manualUpdates == true ? "manual_install" : "no_release"))
        }
        for status in [401, 403, 404, 500] {
            ReleaseProtocol.respond = { _ in (status, ["Content-Type": "application/json"], Data("{}".utf8)) }
            do { _ = try await checker.check(session: session); fatalError("Expected HTTP failure") }
            catch { precondition((error as? ReleaseCheckError) == ([401, 403].contains(status) ? .authenticationRequired : .serverFailure)) }
        }
        ReleaseProtocol.respond = { _ in (200, ["Content-Type": "text/html"], Data("<html>SSO</html>".utf8)) }
        do { _ = try await checker.check(session: session); fatalError("HTML must not be latest") }
        catch { precondition((error as? ReleaseCheckError) == .invalidResponse) }
        ReleaseProtocol.respond = { _ in throw URLError(.timedOut) }
        do { _ = try await checker.check(session: session); fatalError("Expected timeout") }
        catch { precondition((error as? ReleaseCheckError) == .networkFailure) }
        let resources = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: resources) }
        if let repository = packaged.githubReleaseRepository {
            let githubResources = resources.appendingPathComponent("github")
            try FileManager.default.createDirectory(at: githubResources, withIntermediateDirectories: false)
            try JSONSerialization.data(withJSONObject: ["version": "0.3.23", "build": 1,
                "githubReleaseRepository": repository]).write(to: githubResources.appendingPathComponent("release-config.json"))
            let updates = DesktopUpdates(resources: githubResources, session: session)
            var expectedHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            var downloads = 0
            ReleaseProtocol.respond = { request in
                if request.url?.host == "github.com" {
                    downloads += 1
                    return (200, ["Content-Type": "application/octet-stream", "Content-Length": "3"], Data("abc".utf8))
                }
                let tag = "v0.3.24"
                let name = "HH-Public-0.3.24-universal.dmg"
                let payload: [String: Any] = ["tag_name": tag, "draft": false, "prerelease": false, "assets": [[
                    "name": name, "state": "uploaded", "browser_download_url": "https://github.com/\(repository)/releases/download/\(tag)/\(name)",
                    "digest": "sha256:" + expectedHash, "size": 3
                ]]]
                return (200, ["Content-Type": "application/json"], try JSONSerialization.data(withJSONObject: payload))
            }
            expect(await updates.check() && downloads == 0)
            expect(try updates.status()["downloaded"] as? Bool == false)
            await updates.perform(install: false)
            expect(try updates.status()["downloaded"] as? Bool == true)
            expect(downloads == 1)
            expectedHash = String(repeating: "0", count: 64)
            expect(await updates.check())
            await updates.perform(install: false)
            expect(try updates.status()["downloaded"] as? Bool == false)
            expect(try updates.status()["updateError"] is String)
            let cache = try FileManager.default.contentsOfDirectory(atPath: githubResources.appendingPathComponent("desktop-update").path)
            expect(cache.count == 1 && !cache[0].hasPrefix(".download-"))
        }
        try JSONSerialization.data(withJSONObject: ["version": config.version, "build": config.build,
            "manifestURL": config.manifestURL!.absoluteString]).write(to: resources.appendingPathComponent("release-config.json"))
        var presented: [String] = []
        let updates = DesktopUpdates(resources: resources, session: session) { presented.append($0.latestVersion!) }

        let canInstall = CommandLine.arguments.contains("--in-app-install")
        expect(try updates.status()["canInstall"] as? Bool == canInstall)
        var completedChecks = 0
        updates.onChange = {
            if (try! updates.status())["checking"] as? Bool == false { completedChecks += 1 }
        }
        func waitFor(_ condition: () throws -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(3)
            while try !condition() {
                precondition(ContinuousClock.now < deadline, "Background update did not arrive")
                try await Task.sleep(for: .milliseconds(5))
            }
        }
        func latest() throws -> [String: Any] { try updates.status()["result"] as? [String: Any] ?? [:] }
        ReleaseProtocol.respond = { _ in (200, ["Content-Type": "application/json"], try data(release("0.1.7"))) }
        updates.start(interval: .milliseconds(30))
        updates.start(interval: .milliseconds(1)) // starting twice must not add another polling loop
        try await waitFor { completedChecks >= 1 }
        expect(try latest()["state"] as? String == "up_to_date")
        precondition(presented.isEmpty)
        expect(try updates.status()["downloaded"] as? Bool == false)

        // Discover a release without restarting; repeated checks retain settings state and notify once.
        ReleaseProtocol.respond = { _ in (200, ["Content-Type": "application/json"], try data(release("0.2.0"))) }
        let before = completedChecks
        try await waitFor { completedChecks >= before + 3 }
        precondition(presented == ["0.2.0"])
        expect(try latest()["latestVersion"] as? String == "0.2.0")
        expect(try latest()["notes"] as? String == "更新说明")
        expect(try updates.status()["canInstall"] as? Bool == canInstall)
        updates.stop()
        if !canInstall {
            await updates.perform(install: true)
            let status = try updates.status()
            let message = status["updateError"] as? String
            precondition(message == "Open the installer to update manually.")
            precondition(status["busy"] as? Bool == false)
            print("native update error: " + message!)
        }
        // A check already in flight may finish cancelling after stop returns.
        try await waitFor { try updates.status()["checking"] as? Bool == false }
        let stopped = completedChecks
        try await Task.sleep(for: .milliseconds(100))
        precondition(completedChecks == stopped)

        // Menu, settings and timer cannot issue overlapping network checks.
        async let first = updates.check()
        async let second = updates.check()
        let concurrent = await [first, second]
        precondition(concurrent.filter { $0 }.count == 1)
        precondition(presented == ["0.2.0"], "Settings checks must not show a modal")
        ReleaseProtocol.respond = { _ in throw URLError(.timedOut) }
        await updates.check()
        expect(try updates.status()["error"] as? String == "networkFailure")
        expect(try latest()["latestVersion"] as? String == "0.2.0")
        expect(try updates.status()["checking"] as? Bool == false)
        ReleaseProtocol.respond = { _ in (200, ["Content-Type": "application/json"], try data(release("0.3.0"))) }
        await updates.check(notify: true)
        expect(try updates.status()["error"] == nil)
        expect(try updates.status()["checkedAt"] is String)
        precondition(presented == ["0.2.0", "0.3.0"])
        ReleaseProtocol.respond = { _ in (200, ["Content-Type": "application/json"], try data(release("0.2.0"))) }
        await updates.check(notify: true)
        precondition(presented == ["0.2.0", "0.3.0"], "An already announced version must stay silent after rollback")
        let started = ReleaseProtocol.started
        ReleaseProtocol.suspended = true
        updates.start(interval: .milliseconds(30))
        try await waitFor { ReleaseProtocol.started > started }
        updates.stop()
        try await waitFor { try updates.status()["checking"] as? Bool == false }
        expect(try updates.status()["error"] == nil)
        precondition(presented == ["0.2.0", "0.3.0"], "Stopping an in-flight check must not show an alert")
        ReleaseProtocol.suspended = false
        updates.onChange = nil
        let updateDirectory = resources.appendingPathComponent("desktop-update")
        try FileManager.default.createDirectory(at: updateDirectory, withIntermediateDirectories: true)
        let snooze = updateDirectory.appendingPathComponent("snoozed-until")
        try String(Date().addingTimeInterval(12 * 3600).timeIntervalSince1970).write(to: snooze, atomically: true, encoding: .utf8)
        let snoozed = DesktopUpdates(resources: resources, session: session) { _ in fatalError("Snoozed release prompted") }
        let prior = ReleaseProtocol.started
        snoozed.start(interval: .milliseconds(10))
        snoozed.windowOpened()
        try await Task.sleep(for: .milliseconds(70))
        precondition(ReleaseProtocol.started == prior, "Persisted snooze must suppress startup, timer and foreground checks")
        await snoozed.check()
        precondition(ReleaseProtocol.started == prior + 1, "Manual checks bypass snooze")
        snoozed.stop()

        try String(Date().addingTimeInterval(-1).timeIntervalSince1970).write(to: snooze, atomically: true, encoding: .utf8)
        var reopened = false
        let expired = DesktopUpdates(resources: resources, session: session) { _ in reopened = true }
        expired.start(interval: .milliseconds(10))
        try await Task.sleep(for: .milliseconds(70))
        precondition(ReleaseProtocol.started == prior + 1, "Expired snooze must wait for the main window")
        expired.windowOpened()
        try await waitFor { reopened }
        expired.stop()
        precondition(!FileManager.default.fileExists(atPath: snooze.path))

        try String(Date().addingTimeInterval(0.2).timeIntervalSince1970).write(to: snooze, atomically: true, encoding: .utf8)
        var reminded = false
        let scheduled = DesktopUpdates(resources: resources, session: session) { _ in reminded = true }
        scheduled.start(interval: .seconds(3600))
        try await waitFor { reminded }
        scheduled.stop()
        precondition(!FileManager.default.fileExists(atPath: snooze.path))

        let fixture = updateDirectory.appendingPathComponent("fixture.dmg")
        let currentPackage = updateDirectory.appendingPathComponent("update-" + String(repeating: "a", count: 64) + ".dmg")
        let stalePackage = updateDirectory.appendingPathComponent("update-" + String(repeating: "b", count: 64) + ".dmg")
        try Data("current".utf8).write(to: currentPackage)
        try Data("stale".utf8).write(to: stalePackage)
        let unchecked = DesktopUpdates(resources: resources, session: session)
        expect(try unchecked.cleanablePackages().isEmpty)
        await unchecked.check()
        let cleanable = try unchecked.cleanablePackages()
        precondition(cleanable.map { $0.url.lastPathComponent } == [stalePackage.lastPathComponent])
        let cleanup = try unchecked.cleanPackages(confirmed: cleanable)
        precondition(cleanup.removed == 1 && cleanup.failed == 0)
        precondition(FileManager.default.fileExists(atPath: currentPackage.path))
        precondition(!FileManager.default.fileExists(atPath: stalePackage.path))

        let expectedHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        try Data("abc".utf8).write(to: fixture)
        try DesktopUpdateInstaller.verifyDMG(fixture, size: 3, sha256: expectedHash)
        for (size, hash) in [(Int64(4), expectedHash), (Int64(3), String(repeating: "0", count: 64))] {
            do {
                try DesktopUpdateInstaller.verifyDMG(fixture, size: size, sha256: hash)
                fatalError("Corrupt update must not pass archive verification")
            } catch {}
        }

        print("native release checks passed: manifest, numeric versions, rollback, download URL, HTTP, HTML, timeout, credential isolation")
        print("native background updates passed: periodic discovery, notification deduplication, concurrent checks, failure recovery, settings state, stop")
    }
}
