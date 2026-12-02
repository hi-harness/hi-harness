import Foundation
import SQLite3

final class CollectorQueue {
    private var db: OpaquePointer?
    init(path: String, startTime: Double, identity: String) throws {
        try FileManager.default.createDirectory(at: URL(fileURLWithPath: path).deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard sqlite3_open(path, &db) == SQLITE_OK else { throw CollectorError.storageFailure }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
        try execute("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, time REAL NOT NULL, sequence INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY);")
        let statement = try prepare("INSERT OR IGNORE INTO state VALUES(1,?, ?,0)")
        bind(statement, 1, identity); sqlite3_bind_double(statement, 2, startTime)
        guard sqlite3_step(statement) == SQLITE_DONE else { sqlite3_finalize(statement); throw CollectorError.storageFailure }; sqlite3_finalize(statement)
        let check = try prepare("SELECT identity FROM state WHERE id=1"); defer { sqlite3_finalize(check) }
        guard sqlite3_step(check) == SQLITE_ROW, String(cString: sqlite3_column_text(check, 0)) == identity else { throw CollectorError.invalidConfig }
    }
    deinit { sqlite3_close(db) }
    private func execute(_ sql: String) throws { guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw CollectorError.storageFailure } }
    private func prepare(_ sql: String) throws -> OpaquePointer {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { throw CollectorError.storageFailure }
        return statement
    }
    private func bind(_ statement: OpaquePointer, _ index: Int32, _ value: String) { sqlite3_bind_text(statement, index, value, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self)) }
    func cursor() throws -> (Double, Int64) {
        let statement = try prepare("SELECT time,sequence FROM state WHERE id=1"); defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW else { throw CollectorError.storageFailure }
        return (sqlite3_column_double(statement, 0), sqlite3_column_int64(statement, 1))
    }
    // A returning account must not replay notifications captured while another account was active.
    // Keep pending uploads: they already belong to this queue's original identity.
    func advance(to time: Double) throws {
        let statement = try prepare("UPDATE state SET time=?,sequence=0 WHERE time<?")
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_double(statement, 1, time); sqlite3_bind_double(statement, 2, time)
        guard sqlite3_step(statement) == SQLITE_DONE else { throw CollectorError.storageFailure }
    }
    func capture(_ page: NotificationPage) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            for item in page.rows where item.appId != Bundle.main.bundleIdentifier {
                let payload = String(data: try JSONEncoder().encode(item), encoding: .utf8)!
                let insert = try prepare("INSERT OR IGNORE INTO pending SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM seen WHERE id=?)")
                bind(insert, 1, item.id); bind(insert, 2, payload); bind(insert, 3, item.id)
                guard sqlite3_step(insert) == SQLITE_DONE else { sqlite3_finalize(insert); throw CollectorError.storageFailure }; sqlite3_finalize(insert)
                let seen = try prepare("INSERT OR IGNORE INTO seen VALUES(?)"); bind(seen, 1, item.id)
                guard sqlite3_step(seen) == SQLITE_DONE else { sqlite3_finalize(seen); throw CollectorError.storageFailure }; sqlite3_finalize(seen)
            }
            let update = try prepare("UPDATE state SET time=?,sequence=? WHERE id=1"); sqlite3_bind_double(update, 1, page.time); sqlite3_bind_int64(update, 2, page.sequence)
            guard sqlite3_step(update) == SQLITE_DONE else { sqlite3_finalize(update); throw CollectorError.storageFailure }; sqlite3_finalize(update)
            try execute("COMMIT")
        } catch { try? execute("ROLLBACK"); throw error }
    }
    // A disabled source must not leave previously captured content waiting for a later upload.
    func retainSubscriptions(_ subscriptions: NotificationSubscriptions) throws {
        let statement = try prepare("SELECT payload FROM pending")
        defer { sqlite3_finalize(statement) }
        var removed: [CapturedNotification] = []
        while true {
            let result = sqlite3_step(statement)
            if result == SQLITE_DONE { break }
            guard result == SQLITE_ROW, let text = sqlite3_column_text(statement, 0) else { throw CollectorError.storageFailure }
            let item = try JSONDecoder().decode(CapturedNotification.self, from: Data(String(cString: text).utf8))
            if try !subscriptions.accepts(item) { removed.append(item) }
        }
        try acknowledge(removed)
    }
    func pending() throws -> [CapturedNotification] {
        let statement = try prepare("SELECT payload FROM pending ORDER BY rowid LIMIT 100"); defer { sqlite3_finalize(statement) }
        var items: [CapturedNotification] = []
        while true {
            let result = sqlite3_step(statement)
            if result == SQLITE_DONE { return items }
            guard result == SQLITE_ROW, let text = sqlite3_column_text(statement, 0) else { throw CollectorError.storageFailure }
            items.append(try JSONDecoder().decode(CapturedNotification.self, from: Data(String(cString: text).utf8)))
        }
    }
    func acknowledge(_ items: [CapturedNotification]) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            for item in items {
                let statement = try prepare("DELETE FROM pending WHERE id=?"); bind(statement, 1, item.id)
                guard sqlite3_step(statement) == SQLITE_DONE else { sqlite3_finalize(statement); throw CollectorError.storageFailure }; sqlite3_finalize(statement)
            }
            try execute("COMMIT")
        } catch { try? execute("ROLLBACK"); throw error }
    }
}
