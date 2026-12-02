import AppKit
import Foundation

// The owning collector supplies its account/PA/device directory. Preferences never select an identity.
final class NotificationSubscriptions {
    private struct Application: Codable {
        var path: String
        var enabledSince: Double?
    }
    private let file: URL
    private var applications: [String: Application]
    private let formatter: ISO8601DateFormatter
    var enabledSince: [String: Double] { applications.compactMapValues(\.enabledSince) }

    init(directory: URL) throws {
        file = directory.appendingPathComponent("notification-subscriptions.json")
        formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        do {
            applications = try JSONDecoder().decode([String: Application].self, from: Data(contentsOf: file))
            guard applications.allSatisfy({ !$0.key.isEmpty && !$0.value.path.isEmpty && ($0.value.enabledSince?.isFinite ?? true) }) else { throw CollectorError.invalidConfig }
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            applications = [:]
        }
    }

    func accepts(_ notification: CapturedNotification) throws -> Bool {
        guard let since = applications[notification.appId]?.enabledSince else { return false }
        guard let time = formatter.date(from: notification.timestamp) else { throw CollectorError.storageFailure }
        return time.timeIntervalSinceReferenceDate >= since
    }

    func add(_ url: URL) throws {
        guard url.pathExtension == "app", let appId = Bundle(url: url)?.bundleIdentifier, !appId.isEmpty else { throw CollectorError.invalidConfig }
        var next = applications
        next[appId] = Application(path: url.path, enabledSince: next[appId]?.enabledSince ?? Date().timeIntervalSinceReferenceDate)
        try save(next)
    }

    func set(_ appId: String, enabled: Bool) throws {
        guard var application = applications[appId] else { throw CollectorError.invalidConfig }
        application.enabledSince = enabled ? application.enabledSince ?? Date().timeIntervalSinceReferenceDate : nil
        var next = applications; next[appId] = application
        try save(next)
    }

    func remove(_ appId: String) throws {
        var next = applications; next.removeValue(forKey: appId)
        try save(next)
    }

    func view() -> [String: Any] {
        let items: [[String: Any]] = applications.map { appId, application in
            let saved = URL(fileURLWithPath: application.path)
            let url = FileManager.default.fileExists(atPath: saved.path) ? saved : NSWorkspace.shared.urlForApplication(withBundleIdentifier: appId)
            let name = url.map { FileManager.default.displayName(atPath: $0.path) } ?? saved.lastPathComponent
            var row: [String: Any] = ["appId": appId, "name": name.hasSuffix(".app") ? String(name.dropLast(4)) : name, "enabled": application.enabledSince != nil]
            if let url, let icon = icon(at: url) { row["icon"] = icon }
            return row
        }.sorted { ($0["name"] as! String).localizedStandardCompare($1["name"] as! String) == .orderedAscending }
        return ["applications": items, "selectedCount": enabledSince.count]
    }

    private func save(_ next: [String: Application]) throws {
        try JSONEncoder().encode(next).write(to: file, options: .atomic)
        applications = next
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }

    private func icon(at url: URL) -> String? {
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 64, pixelsHigh: 64, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
              let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
        NSGraphicsContext.saveGraphicsState(); defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = context
        NSWorkspace.shared.icon(forFile: url.path).draw(in: NSRect(x: 0, y: 0, width: 64, height: 64))
        return bitmap.representation(using: .png, properties: [:]).map { "data:image/png;base64," + $0.base64EncodedString() }
    }
}
