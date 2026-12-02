import AppKit
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: swift render-dmg-background.swift <output.png> <app-name>")
}
let output = URL(fileURLWithPath: CommandLine.arguments[1])
let appName = CommandLine.arguments[2]
let width = 720, height = 540
let context = CGContext(data: nil, width: width * 2, height: height * 2,
    bitsPerComponent: 8, bytesPerRow: width * 8,
    space: CGColorSpace(name: CGColorSpace.sRGB)!,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
context.scaleBy(x: 2, y: 2)
let colors = [
    CGColor(red: 0.94, green: 0.97, blue: 1, alpha: 1),
    CGColor(red: 0.84, green: 0.92, blue: 1, alpha: 1),
    CGColor(red: 0.96, green: 0.98, blue: 1, alpha: 1),
] as CFArray
let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
    colors: colors, locations: [0, 0.52, 1])!
context.drawLinearGradient(gradient, start: CGPoint(x: 0, y: height),
    end: CGPoint(x: width, y: 0), options: [])
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
func text(_ value: String, y: CGFloat, size: CGFloat, weight: NSFont.Weight, color: NSColor) {
    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = .center
    (value as NSString).draw(in: CGRect(x: 24, y: y, width: 672, height: 46), withAttributes: [
        .font: NSFont.systemFont(ofSize: size, weight: weight),
        .foregroundColor: color, .paragraphStyle: paragraph,
    ])
}
text("拖入应用程序，即可安装", y: CGFloat(height) - 122, size: 30, weight: .semibold,
    color: NSColor(calibratedRed: 0.12, green: 0.16, blue: 0.22, alpha: 1))
text("Drag \(appName) to Applications", y: CGFloat(height) - 161, size: 19, weight: .regular,
    color: NSColor(calibratedRed: 0.34, green: 0.39, blue: 0.46, alpha: 1))
NSGraphicsContext.restoreGraphicsState()
// Only guidance belongs in the background; Finder supplies the real draggable icons and labels.
context.setStrokeColor(CGColor(red: 0.02, green: 0.55, blue: 1, alpha: 1))
context.setLineWidth(7)
context.setLineCap(.round)
context.setLineJoin(.round)
context.move(to: CGPoint(x: 334, y: CGFloat(height) - 255))
context.addLine(to: CGPoint(x: 386, y: CGFloat(height) - 255))
context.move(to: CGPoint(x: 371, y: CGFloat(height) - 240))
context.addLine(to: CGPoint(x: 386, y: CGFloat(height) - 255))
context.addLine(to: CGPoint(x: 371, y: CGFloat(height) - 270))
context.strokePath()
guard let destination = CGImageDestinationCreateWithURL(output as CFURL,
    UTType.png.identifier as CFString, 1, nil) else { fatalError("Cannot create DMG background") }
// Explicit DPI makes the 2x image occupy 720 × 540 points in Finder.
CGImageDestinationAddImage(destination, context.makeImage()!,
    [kCGImagePropertyDPIWidth: 144, kCGImagePropertyDPIHeight: 144] as CFDictionary)
guard CGImageDestinationFinalize(destination) else { fatalError("Cannot save DMG background") }
