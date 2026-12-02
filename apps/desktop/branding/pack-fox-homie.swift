import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Pack the generated Fox Homie poses into equal cells without redrawing the character.
guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: swift pack-fox-homie.swift <source.png> <spritesheet.png>")
}
let input = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
guard let source = CGImageSourceCreateWithURL(input as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
      image.width == 1122, image.height == 1402 else {
    fatalError("Expected the original 1122 x 1402 Fox Homie source")
}
let colors = CGColorSpace(name: CGColorSpace.sRGB)!
func context(_ width: Int, _ height: Int) -> CGContext {
    let result = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: width * 4, space: colors, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    result.interpolationQuality = .high
    return result
}
let decoded = context(image.width, image.height)
decoded.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
let pixels = decoded.data!.assumingMemoryBound(to: UInt8.self)
func visible(_ x: Int, _ y: Int) -> Bool { pixels[(y * image.width + x) * 4 + 3] >= 128 }
func spans(_ values: [Bool]) -> [Range<Int>] {
    var result: [Range<Int>] = [], start: Int?
    for (index, occupied) in (values + [false]).enumerated() {
        if occupied && start == nil { start = index }
        if !occupied, let first = start { result.append(first..<index); start = nil }
    }
    return result
}
let sourceRows = spans((0..<image.height).map { y in (0..<image.width).contains { visible($0, y) } })
precondition(sourceRows.count == 10, "Expected ten separated pose rows")
let cell = 192, columns = 8, rows = 8
let atlas = context(columns * cell, rows * cell)
// Only the eight verified action rows ship; the extra gaze sketches are not directional enough.
for (row, yRange) in sourceRows.prefix(rows).enumerated() {
    let poses = spans((0..<image.width).map { x in yRange.contains { visible(x, $0) } })
    precondition(poses.count == columns, "Expected eight separated poses per row")
    for (column, xRange) in poses.enumerated() {
        let bounds = CGRect(x: xRange.lowerBound - 2, y: yRange.lowerBound - 2,
            width: xRange.count + 4, height: yRange.count + 4)
        let pose = image.cropping(to: bounds)!
        // A shared scale preserves animation size changes; a shared baseline avoids vertical jitter.
        let width = Double(pose.width) * 1.18, height = Double(pose.height) * 1.18
        atlas.draw(pose, in: CGRect(x: Double(column * cell) + (Double(cell) - width) / 2,
            y: Double((rows - row - 1) * cell + 24), width: width, height: height))
    }
}
let destination = CGImageDestinationCreateWithURL(output as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(destination, atlas.makeImage()!, nil)
precondition(CGImageDestinationFinalize(destination))
print("Packed 64 Fox Homie action frames into 1536 x 1536")
