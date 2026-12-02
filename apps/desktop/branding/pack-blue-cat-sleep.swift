import AppKit
import ImageIO
import UniformTypeIdentifiers

// Append eight breathing frames to the original eleven rows; repeat runs replace only that row.
precondition(CommandLine.arguments.count == 3, "Usage: swift pack-blue-cat-sleep.swift <sleep.png> <spritesheet.png>")
let poseURL = URL(fileURLWithPath: CommandLine.arguments[1])
let atlasURL = URL(fileURLWithPath: CommandLine.arguments[2])
let source = CGImageSourceCreateWithURL(atlasURL as CFURL, nil)!
let original = CGImageSourceCreateImageAtIndex(source, 0, nil)!
precondition(original.width == 1536 && [2288, 2496].contains(original.height))
let base = original.cropping(to: CGRect(x: 0, y: 0, width: 1536, height: 2288))!
let pose = NSImage(contentsOf: poseURL)!
let width = 1536, height = 2496, cellWidth = 192, cellHeight = 208
let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
    bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
context.interpolationQuality = .high
context.draw(base, in: CGRect(x: 0, y: cellHeight, width: 1536, height: 2288))
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
for frame in 0..<8 {
    let breath = sin(Double(frame) / 8 * 2 * .pi)
    let imageWidth = Double(cellWidth) * 0.96
    let imageHeight = imageWidth * pose.size.height / pose.size.width * (1 + 0.018 * breath)
    context.saveGState()
    context.clip(to: CGRect(x: frame * cellWidth, y: 0, width: cellWidth, height: cellHeight))
    pose.draw(in: CGRect(x: Double(frame * cellWidth) + (Double(cellWidth) - imageWidth) / 2,
        y: -Double(cellWidth) * 0.1, width: imageWidth, height: imageHeight))
    for index in 0..<3 {
        let offset = Double(index), scale = Double(cellHeight) / 108
        ("z" as NSString).draw(at: NSPoint(x: Double(frame * cellWidth + cellWidth / 2) + (14 + offset * 8) * scale,
            y: Double(cellHeight) * 0.62 + (offset * 8 + breath * 1.5) * scale), withAttributes: [
                .font: NSFont.systemFont(ofSize: (8 + offset * 1.5) * scale, weight: .medium),
                .foregroundColor: NSColor(calibratedRed: 0.34, green: 0.43, blue: 0.7, alpha: 0.65 - offset * 0.12),
            ])
    }
    context.restoreGState()
}
NSGraphicsContext.restoreGraphicsState()
let destination = CGImageDestinationCreateWithURL(atlasURL as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(destination, context.makeImage()!, nil)
precondition(CGImageDestinationFinalize(destination))
print("Packed Blue Cat sleeping frames 88–95 into 1536 x 2496")
