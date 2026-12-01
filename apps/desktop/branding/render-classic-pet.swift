import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Compile the existing editable hi harness layers into the declarative Pet animation atlas.
guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: swift render-classic-pet.swift <layers.png> <pet-package-directory>")
}
let sourceURL = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil),
      let layers = CGImageSourceCreateImageAtIndex(source, 0, nil), layers.width == 1774, layers.height == 887 else {
    fatalError("Expected the original 1774 x 887 hi harness layer atlas")
}
let body = layers.cropping(to: CGRect(x: 157, y: 34, width: 805, height: 840))!
let leftEye = layers.cropping(to: CGRect(x: 1163, y: 187, width: 145, height: 185))!
let rightEye = layers.cropping(to: CGRect(x: 1448, y: 183, width: 142, height: 185))!
let hand = layers.cropping(to: CGRect(x: 1267, y: 461, width: 296, height: 369))!
let colors = CGColorSpace(name: CGColorSpace.sRGB)!
let cell = 192, columns = 8, rows = 18
func context(_ width: Int, _ height: Int) -> CGContext {
    let value = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: width * 4, space: colors, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    value.interpolationQuality = .high
    return value
}
struct Pose {
    var x = 0.0, y = 0.0, tilt = 0.0, scale = 1.0, arm = 0.0
    var eyes = 1.0, lookX = 0.0, lookY = 0.0
}
func render(_ pose: Pose) -> CGImage {
    let c = context(cell, cell)
    c.scaleBy(x: Double(cell) / 256, y: Double(cell) / 256)
    c.translateBy(x: 128 + pose.x, y: 128 - pose.y)
    c.rotate(by: pose.tilt * .pi / 180)
    c.scaleBy(x: pose.scale, y: pose.scale)
    c.translateBy(x: -128, y: -128)
    func draw(_ image: CGImage, _ rect: CGRect) {
        c.draw(image, in: CGRect(x: rect.minX, y: 256 - rect.maxY, width: rect.width, height: rect.height))
    }
    c.saveGState()
    c.translateBy(x: 185, y: 105)
    c.rotate(by: pose.arm * .pi / 180)
    c.translateBy(x: -185, y: -105)
    draw(hand, CGRect(x: 170, y: 88, width: 68, height: 85))
    c.restoreGState()
    draw(body, CGRect(x: 25, y: 27, width: 187, height: 195.13))
    let eyeHeight = 42.5 * pose.eyes
    draw(leftEye, CGRect(x: 89 + pose.lookX, y: 109 + pose.lookY - eyeHeight / 2, width: 33.3, height: eyeHeight))
    draw(rightEye, CGRect(x: 148 + pose.lookX, y: 88 + pose.lookY - eyeHeight / 2, width: 32.6, height: eyeHeight))
    return c.makeImage()!
}
let actions: [(String, Int)] = [("idle", 200), ("working", 125), ("waiting", 150), ("failed", 100),
    ("review", 100), ("greet", 125), ("dragLeft", 60), ("dragRight", 60)]
var frames: [CGImage] = [], clips: [String: Any] = [:]
for (action, delay) in actions {
    let first = frames.count
    for index in 0..<16 {
        let phase = Double(index) / 16, wave = sin(phase * 2 * .pi)
        var pose = Pose()
        switch action {
        case "idle":
            pose.y = -1.5 * wave; pose.scale = 1 + 0.008 * wave
            if index == 11 { pose.eyes = 0.08 }; if index == 12 { pose.eyes = 0.55 }
        case "working":
            pose.tilt = 4 * wave; pose.y = -2 * sin(phase * 4 * .pi)
            pose.arm = 14 * sin(phase * 4 * .pi); pose.lookX = 4 * wave; pose.lookY = 3
            pose.eyes = 0.82
        case "waiting":
            pose.tilt = 7 + 2 * wave; pose.arm = -12; pose.lookY = -4
            pose.y = -1.5 * wave; if index == 12 { pose.eyes = 0.1 }
        case "failed":
            pose.x = 3 * sin(phase * 4 * .pi); pose.tilt = 5 * wave
            pose.arm = -20; pose.eyes = 0.58; pose.lookY = 4
        case "review":
            pose.y = -6 * pow(sin(phase * .pi), 2); pose.arm = 10 * sin(phase * 4 * .pi)
            pose.scale = 1 + 0.02 * wave; if index == 6 { pose.eyes = 0.1 }
        case "greet":
            pose.arm = 22 * sin(phase * 4 * .pi); pose.tilt = 2 * wave
            if index == 11 { pose.eyes = 0.1 }; if index == 12 { pose.eyes = 0.6 }
        case "dragLeft", "dragRight":
            let sign = action == "dragLeft" ? 1.0 : -1.0
            pose.tilt = sign * (11 + 2 * wave); pose.x = -sign * 3
            pose.y = -2 * sin(phase * 4 * .pi); pose.lookX = -sign * 5
            pose.arm = sign * 14 + 4 * wave
        default: fatalError("Unknown action")
        }
        frames.append(render(pose))
    }
    clips[action] = ["frames": Array(first..<frames.count), "durationsMs": Array(repeating: delay, count: 16)]
}
let lookDirections = Array(frames.count..<(frames.count + 16))
for direction in 0..<16 {
    let angle = Double(direction) * .pi / 8
    var pose = Pose()
    pose.lookX = 5 * sin(angle); pose.lookY = -4 * cos(angle); pose.tilt = -2 * sin(angle)
    frames.append(render(pose))
}
let atlas = context(columns * cell, rows * cell)
for (index, frame) in frames.enumerated() {
    atlas.draw(frame, in: CGRect(x: index % columns * cell, y: (rows - 1 - index / columns) * cell, width: cell, height: cell))
}
let asset = output.appendingPathComponent("assets/spritesheet.png")
let destination = CGImageDestinationCreateWithURL(asset as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(destination, atlas.makeImage()!, nil)
guard CGImageDestinationFinalize(destination) else { fatalError("Cannot write atlas") }
let file = output.appendingPathComponent("pet.json")
var manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
manifest["version"] = "1.1.1"
manifest["description"] = "经典 hi harness 伙伴，支持眨眼、招手、任务状态、拖动和鼠标注视。"
manifest["pet"] = ["schemaVersion": 1, "renderer": "sprite-sheet", "atlas": "assets/spritesheet.png",
    "columns": columns, "rows": rows, "frameWidth": cell, "frameHeight": cell,
    "posterFrame": 0, "clips": clips, "lookDirections": lookDirections]
try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]).write(to: file)
print("hi harness classic: \(frames.count) frames, \(columns * cell)x\(rows * cell), \(try Data(contentsOf: asset).count) bytes")
