import Foundation

struct GitHubReleaseUpdate {
    let repository: String
    let currentVersion: String

    private struct Release: Decodable {
        struct Asset: Decodable {
            let name: String
            let state: String
            let browserDownloadUrl: String
            let digest: String?
            let size: Int64
        }
        let tagName: String
        let draft: Bool
        let prerelease: Bool
        let body: String?
        let assets: [Asset]
    }

    func check(session: URLSession) async throws -> ReleaseCheckResult {
        guard repository.range(of: #"^[A-Za-z0-9_-]+/[A-Za-z0-9_-][A-Za-z0-9_.-]*\z"#, options: .regularExpression) != nil,
              let url = URL(string: "https://api.github.com/repos/\(repository)/releases/latest"),
              ReleaseVersion(currentVersion) != nil else { throw ReleaseCheckError.invalidConfiguration }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("hi-harness-desktop", forHTTPHeaderField: "User-Agent")
        request.httpShouldHandleCookies = false
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: request) }
        catch { throw ReleaseCheckError.networkFailure }
        guard let http = response as? HTTPURLResponse, http.url == url else { throw ReleaseCheckError.invalidResponse }
        if http.statusCode == 404 {
            return ReleaseCheckResult(state: "no_release", currentVersion: currentVersion,
                latestVersion: nil, downloadURL: nil, notes: nil, sha256: nil, size: nil)
        }
        guard http.statusCode == 200 else { throw ReleaseCheckError.serverFailure }
        guard http.mimeType == "application/json" else { throw ReleaseCheckError.invalidResponse }
        #if arch(arm64)
        return try evaluate(data, architectures: ["arm64", "universal"])
        #else
        return try evaluate(data, architectures: ["universal"])
        #endif
    }

    func evaluate(_ data: Data, architectures: [String]) throws -> ReleaseCheckResult {
        guard data.count <= 1024 * 1024, let current = ReleaseVersion(currentVersion) else {
            throw ReleaseCheckError.invalidResponse
        }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        guard let release = try? decoder.decode(Release.self, from: data),
              !release.draft, !release.prerelease, release.tagName.hasPrefix("v"),
              let version = ReleaseVersion(String(release.tagName.dropFirst())), !version.isDevelopment else {
            throw ReleaseCheckError.invalidResponse
        }
        let latest = String(release.tagName.dropFirst())
        let notes = release.body.map { String($0.prefix(8000)) }
        func result(_ state: String, url: URL? = nil, hash: String? = nil, size: Int64? = nil) -> ReleaseCheckResult {
            ReleaseCheckResult(state: state, currentVersion: currentVersion,
                latestVersion: latest, downloadURL: url, notes: notes, sha256: hash, size: size)
        }
        guard version > current else { return result("up_to_date") }
        for architecture in architectures {
            let suffix = "-\(latest)-\(architecture).dmg"
            let names = ["hi-harness", "hi-harness-public", "HH-Public", "hi.harness", "hi harness"].map { $0 + suffix }
            guard let asset = names.lazy.compactMap({ name in
                release.assets.first { $0.name == name && $0.state == "uploaded" }
            }).first else { continue }
            let name = asset.name.replacingOccurrences(of: " ", with: "%20")
            let expected = "https://github.com/\(repository)/releases/download/\(release.tagName)/\(name)"
            guard asset.browserDownloadUrl == expected, let url = URL(string: expected),
                  let digest = asset.digest, digest.range(of: #"^sha256:[a-fA-F0-9]{64}\z"#, options: .regularExpression) != nil,
                  asset.size > 0, asset.size <= 512 * 1024 * 1024 else { throw ReleaseCheckError.invalidResponse }
            return result("update_available", url: url, hash: String(digest.dropFirst(7)), size: asset.size)
        }
        return result("no_compatible_asset")
    }

    @MainActor func download(_ url: URL, to destination: URL, size: Int64, sha256: String,
                  session: URLSession, onProgress: @escaping @Sendable (Int) -> Void,
                  onVerify: @MainActor () -> Void) async throws {
        guard Self.allowsDownload(url) else { throw ReleaseCheckError.invalidResponse }
        try await DesktopUpdateDownload.save(url, to: destination, size: size, sha256: sha256,
            session: session, allowedURL: Self.allowsDownload, onProgress: onProgress, onVerify: onVerify)
    }

    static func allowsDownload(_ url: URL) -> Bool {
        url.scheme == "https" && url.user == nil && url.password == nil && url.port == nil &&
            url.fragment == nil && ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].contains(url.host ?? "")
    }
}
