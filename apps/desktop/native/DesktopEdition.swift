import Foundation

enum DesktopEdition {
    static let autoDownloadPreference: String? = nil
    static func beforeLaunch() {}
    static func storageCategory(_ directory: String, _ child: String?) -> String? { nil }
}
