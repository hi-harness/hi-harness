import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: swift render-app-icon.swift <logo-source.png> <app-icon.png>")
}
let input = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
guard let source = CGImageSourceCreateWithURL(input as CFURL, nil),
      let original = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fatalError("Cannot read the logo source PNG")
}
let colors = CGColorSpace(name: CGColorSpace.sRGB)!
let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
let size = 1024
let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
    bytesPerRow: size * 4, space: colors, bitmapInfo: bitmapInfo)!
context.setShouldAntialias(true)
context.interpolationQuality = .high
let plate = CGPath(roundedRect: CGRect(x: 64, y: 64, width: 896, height: 896),
    cornerWidth: 196, cornerHeight: 196, transform: nil)
context.addPath(plate)
context.clip()
context.draw(original, in: plate.boundingBox)
guard let destination = CGImageDestinationCreateWithURL(output as CFURL,
    UTType.png.identifier as CFString, 1, nil) else { fatalError("Cannot create the app icon") }
CGImageDestinationAddImage(destination, context.makeImage()!, nil)
guard CGImageDestinationFinalize(destination) else { fatalError("Cannot save the app icon") }
print("hi harness app icon: 1024x1024, 896px rounded plate, 196px corner radius")
