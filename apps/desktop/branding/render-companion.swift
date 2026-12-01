import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: swift render-companion.swift <layers.png> <output-directory>")
}
let sourceURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outputURL = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil),
      let atlas = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fatalError("Cannot read companion animation layers")
}
guard atlas.width == 1774 && atlas.height == 887 else {
    fatalError("Expected the 1774 x 887 companion layer atlas")
}
let body = atlas.cropping(to: CGRect(x: 157, y: 34, width: 805, height: 840))!
let leftEye = atlas.cropping(to: CGRect(x: 1163, y: 187, width: 145, height: 185))!
let rightEye = atlas.cropping(to: CGRect(x: 1448, y: 183, width: 142, height: 185))!
let hand = atlas.cropping(to: CGRect(x: 1267, y: 461, width: 296, height: 369))!
let size = 256
let colors = CGColorSpace(name: CGColorSpace.sRGB)!

// Layout uses a top-left origin. Rotation is limited to the shoulder;
// each eye closes about its own center, keeping the face and body still.
func frame(angle: Double, openness: Double) -> CGImage {
    let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                            bytesPerRow: size * 4, space: colors,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .high
    func draw(_ image: CGImage, _ rect: CGRect) {
        context.draw(image, in: CGRect(x: rect.minX, y: Double(size) - rect.maxY,
                                      width: rect.width, height: rect.height))
    }
    context.saveGState()
    context.translateBy(x: 185, y: 256 - 151)
    context.rotate(by: angle)
    context.translateBy(x: -185, y: -(256 - 151))
    draw(hand, CGRect(x: 170, y: 88, width: 68, height: 85))
    context.restoreGState()
    draw(body, CGRect(x: 25, y: 27, width: 187, height: 195.13))
    let eyeHeight = 42.5 * openness
    draw(leftEye, CGRect(x: 89, y: 109 - eyeHeight / 2, width: 33.3, height: eyeHeight))
    draw(rightEye, CGRect(x: 148, y: 88 - eyeHeight / 2, width: 32.6, height: eyeHeight))
    return context.makeImage()!
}

let fps = 25.0
let loopSeconds = 7.2
var frames: [CGImage] = []
var durations: [Double] = []
var previousAngle = Double.nan
var previousOpenness = Double.nan
for index in 0..<Int(loopSeconds * fps) {
    let time = Double(index) / fps
    var angle = 0.0
    if time > 0.4 && time < 4.4 {
        let phase = (time - 0.4) / 4
        let ramp = min(1, min(phase / 0.1, (1 - phase) / 0.1))
        let easing = ramp * ramp * (3 - 2 * ramp)
        angle = 16 * .pi / 180 * sin(phase * 4 * .pi) * easing
    }
    var openness = 1.0
    for blinkStart in [1.72, 5.6] {
        let elapsed = time - blinkStart
        if elapsed >= 0 && elapsed < 0.28 {
            let progress = elapsed < 0.08 ? elapsed / 0.08 : (0.28 - elapsed) / 0.2
            openness = 1 - 0.93 * sin(progress * .pi / 2)
        }
    }
    if abs(angle - previousAngle) < 0.000001 && abs(openness - previousOpenness) < 0.000001 {
        durations[durations.count - 1] += 1 / fps
    } else {
        frames.append(frame(angle: angle, openness: openness))
        durations.append(1 / fps)
    }
    previousAngle = angle
    previousOpenness = openness
}

func save(_ filename: String, type: UTType, images: [CGImage], delays: [Double]) {
    let file = outputURL.appendingPathComponent(filename)
    guard let destination = CGImageDestinationCreateWithURL(file as CFURL,
        type.identifier as CFString, images.count, nil) else { fatalError("Cannot create \(filename)") }
    if type == .gif {
        CGImageDestinationSetProperties(destination,
            [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary)
    }
    for (index, image) in images.enumerated() {
        let properties: CFDictionary? = type == .gif
            ? [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: delays[index]]] as CFDictionary : nil
        CGImageDestinationAddImage(destination, image, properties)
    }
    guard CGImageDestinationFinalize(destination) else { fatalError("Cannot finish \(filename)") }
    let bytes = try! file.resourceValues(forKeys: [.fileSizeKey]).fileSize!
    print("\(filename): \(images.count) frames, \(bytes) bytes")
}
save("hh-companion-wave.gif", type: .gif, images: frames, delays: durations)
save("hh-companion-still.png", type: .png, images: [frames[0]], delays: [0])
print("Loop: \(durations.reduce(0, +)) seconds")

// The app uses animated SVG to preserve smooth alpha edges and avoid storing
// the unchanged body in every frame. GIF is the portable downloadable preview.
func embeddedPNG(_ image: CGImage, width: Int, height: Int) -> String {
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                            bytesPerRow: width * 4, space: colors,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, context.makeImage()!, nil)
    guard CGImageDestinationFinalize(destination) else { fatalError("Cannot encode animation layer") }
    return "data:image/png;base64," + (data as Data).base64EncodedString()
}
let svg = """
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" role="img" aria-label="hi harness 小伙伴缓慢招手与眨眼">
  <style>
    .hand { transform-origin: 185px 151px; animation: wave 7.2s ease-in-out infinite; }
    .left-eye { transform-origin: 105.65px 109px; }
    .right-eye { transform-origin: 164.3px 88px; }
    .eye { animation: blink 7.2s linear infinite; }
    @keyframes wave {
      0%, 5.556%, 19.444%, 33.333%, 47.222%, 61.111%, 100% { transform: rotate(0deg); }
      12.5%, 40.278% { transform: rotate(-16deg); }
      26.389%, 54.167% { transform: rotate(16deg); }
    }
    @keyframes blink {
      0%, 23.889%, 27.778%, 77.778%, 81.667%, 100% { transform: scaleY(1); }
      25%, 78.889% { transform: scaleY(0.07); }
    }
    @media (prefers-reduced-motion: reduce) {
      .hand, .eye { animation: none; }
    }
  </style>
  <g class="hand"><image x="170" y="88" width="68" height="85" href="\(embeddedPNG(hand, width: 136, height: 170))" /></g>
  <image x="25" y="27" width="187" height="195.13" href="\(embeddedPNG(body, width: 374, height: 390))" />
  <g class="eye left-eye"><image x="89" y="87.75" width="33.3" height="42.5" href="\(embeddedPNG(leftEye, width: 68, height: 86))" /></g>
  <g class="eye right-eye"><image x="148" y="66.75" width="32.6" height="42.5" href="\(embeddedPNG(rightEye, width: 66, height: 86))" /></g>
</svg>
"""
let svgFile = outputURL.appendingPathComponent("hh-companion-wave.svg")
try svg.write(to: svgFile, atomically: true, encoding: .utf8)
print("hh-companion-wave.svg: \(svg.utf8.count) bytes")
