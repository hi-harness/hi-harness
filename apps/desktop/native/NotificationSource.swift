import Foundation
import SQLite3
import AppKit

enum CollectorError: String, Error { case permissionOrDatabaseUnavailable, notificationPermissionDenied, unsupportedSchema, invalidNotification, storageFailure, invalidConfig, uploadFailed, unauthenticated }
struct CapturedNotification: Codable {
    let id: String
    let appId: String
    let appName: String?
    let timestamp: String
    let title: String
    let subtitle: String
    let text: String
}
struct NotificationPage { let rows: [CapturedNotification]; let time: Double; let sequence: Int64 }

// Notification Center's store is an experimental, OS-version-specific source. Always read-only.
func readNotifications(path: String, afterTime: Double, afterSequence: Int64, subscriptions: [String: Double]) throws -> NotificationPage {
    var db: OpaquePointer?
    guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
        sqlite3_close(db); throw CollectorError.permissionOrDatabaseUnavailable
    }
    defer { sqlite3_close(db) }
    sqlite3_busy_timeout(db, 2000)
    let sql = "SELECT r.rec_id,r.uuid,r.data,r.delivered_date,a.identifier FROM record r JOIN app a ON r.app_id=a.app_id WHERE r.delivered_date>? OR (r.delivered_date=? AND r.rec_id>?) ORDER BY r.delivered_date,r.rec_id LIMIT 200"
    var statement: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw CollectorError.unsupportedSchema }
    defer { sqlite3_finalize(statement) }
    sqlite3_bind_double(statement, 1, afterTime); sqlite3_bind_double(statement, 2, afterTime); sqlite3_bind_int64(statement, 3, afterSequence)
    let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var rows: [CapturedNotification] = []
    var lastTime = afterTime, lastSequence = afterSequence
    while true {
        let status = sqlite3_step(statement)
        if status == SQLITE_DONE { return NotificationPage(rows: rows, time: lastTime, sequence: lastSequence) }
        guard status == SQLITE_ROW else { throw CollectorError.permissionOrDatabaseUnavailable }
        lastTime = sqlite3_column_double(statement, 3); lastSequence = sqlite3_column_int64(statement, 0)
        guard let app = sqlite3_column_text(statement, 4) else { throw CollectorError.invalidNotification }
        let appId = String(cString: app)
        // Scan every row so unselected applications cannot hold the cursor back. Their content is not decoded.
        guard let enabledSince = subscriptions[appId], lastTime >= enabledSince else { continue }
        guard let uuid = sqlite3_column_blob(statement, 1), let blob = sqlite3_column_blob(statement, 2) else { throw CollectorError.invalidNotification }
        let id = Data(bytes: uuid, count: Int(sqlite3_column_bytes(statement, 1))).map { String(format: "%02x", $0) }.joined()
        let data = Data(bytes: blob, count: Int(sqlite3_column_bytes(statement, 2)))
        guard let plist = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any], let request = plist["req"] as? [String: Any] else { throw CollectorError.invalidNotification }
        func field(_ value: Any?) -> String {
            if let string = value as? String { return string }
            if let values = value as? [Any] { return (values.count > 1 ? values[1] as? String : values.first as? String) ?? "" }
            return ""
        }
        let appName = NSWorkspace.shared.urlForApplication(withBundleIdentifier: appId).map {
            FileManager.default.displayName(atPath: $0.path).replacingOccurrences(of: ".app", with: "")
        }
        let item = CapturedNotification(id: id, appId: appId, appName: appName, timestamp: formatter.string(from: Date(timeIntervalSinceReferenceDate: lastTime)), title: field(request["titl"]), subtitle: field(request["subt"]), text: field(request["body"]))
        rows.append(item)
    }
}
