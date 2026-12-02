// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "DMGLayout",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(url: "https://github.com/sindresorhus/DSStore.git", exact: "1.1.0"),
    ],
    targets: [
        .executableTarget(name: "DMGLayout", dependencies: ["DSStore"]),
    ]
)
