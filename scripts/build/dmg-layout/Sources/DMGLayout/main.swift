import DSStore
import Foundation

guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: DMGLayout <mounted-volume> <app-name>")
}

let volume = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let background = volume.appendingPathComponent(".background/install.png")
let appName = CommandLine.arguments[2]
let installGuide = "安装说明.md"

var store = DSStore()
store.setViewStyle(DSStore.ViewStyle.icon)
store.setWindowSettings(.init(
    windowBounds: "{{200, 160}, {720, 568}}",
    containerShowSidebar: false,
    showSidebar: false,
    showTabView: false,
    showToolbar: false,
    showStatusBar: false,
    showPathBar: false
))
store.setIconViewSettings(.init(textSize: 14, iconSize: 128, gridSpacing: 100))
// Generate the background alias on the image itself so it resolves after remounting.
try store.setBackgroundPicture(imageURL: background, relativeTo: volume)
// Finder also stores a bookmark so it can resolve pictures on remounted APFS images.
let bookmark = try background.bookmarkData(options: .minimalBookmark, relativeTo: volume)
// Finder stores the first 1,500 bytes in pBBk and any remainder in pBB0.
let bookmarkRecordSize = 1500
store.add(.init(filename: ".", type: .custom(.literal("pBBk")), value: .data(bookmark.prefix(bookmarkRecordSize))))
if bookmark.count > bookmarkRecordSize {
    store.add(.init(filename: ".", type: .custom(.literal("pBB0")), value: .data(bookmark.dropFirst(bookmarkRecordSize))))
}
store.add(.init(filename: ".", type: .viewSortVersion, value: .uint32(1)))
try store.setIconPosition(for: appName + ".app", x: 180, y: 255)
try store.setIconPosition(for: "Applications", x: 540, y: 255)
if FileManager.default.fileExists(atPath: volume.appendingPathComponent(installGuide).path) {
    try store.setIconPosition(for: installGuide, x: 360, y: 420)
}
try store.write(to: volume.appendingPathComponent(".DS_Store"))
