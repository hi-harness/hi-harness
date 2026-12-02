import AppKit
import CryptoKit
import ImageIO

enum PetFileLimits {
    static let archiveBytes = 20 * 1024 * 1024
    static let assetBytes = 20 * 1024 * 1024
}

enum PetError: Error, Equatable { case invalidDefinition, invalidAsset, unavailable, conflict, identityChanged }
enum CompanionSpriteState: String, Codable, CaseIterable {
    case idle, working, waiting, failed, review, sleeping
    case waving = "greet", left = "dragLeft", right = "dragRight"
}
enum PetSelection: Codable {
    case random, fixed(Int)
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let index = try? value.decode(Int.self) { self = .fixed(index) }
        else if try value.decode(String.self) == "random" { self = .random }
        else { throw PetError.invalidDefinition }
    }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self { case .random: try value.encode("random"); case .fixed(let index): try value.encode(index) }
    }
}
enum PetImageFormat: String {
    case png, svg, gif

    init?(path: String) { self.init(rawValue: (path as NSString).pathExtension) }
    var mime: String {
        switch self {
        case .png: return "image/png"
        case .svg: return "image/svg+xml"
        case .gif: return "image/gif"
        }
    }
}
struct PetGrid: Codable { let atlas: String; let columns: Int, rows: Int }
struct PetClip: Codable {
    var atlas: String? = nil
    var variants: [PetClip]? = nil
    var selection: PetSelection? = nil
    let frames: [Int]
    let durationsMs: [Int]
    var duration: Double { Double(durationsMs.reduce(0, +)) / 1000 }
    func frame(at elapsed: Double) -> Int { pose(at: elapsed).frame }

    func pose(at elapsed: Double) -> (frame: Int, delay: Double?) {
        let total = Double(durationsMs.reduce(0, +))
        var time = (max(0, elapsed) * 1000).truncatingRemainder(dividingBy: total)
        var index = 0
        while index < frames.count - 1, time >= Double(durationsMs[index]) {
            time -= Double(durationsMs[index])
            index += 1
        }
        let frame = frames[index]
        var delay = Double(durationsMs[index]) - time
        for offset in 1..<frames.count {
            let next = (index + offset) % frames.count
            if frames[next] != frame { return (frame, delay / 1000) }
            delay += Double(durationsMs[next])
        }
        return (frame, nil)
    }
}
struct PetDefinition: Codable {
    let schemaVersion: Int, renderer: String, atlas: String
    let columns: Int, rows: Int, frameWidth: Int, frameHeight: Int, posterFrame: Int
    var sheets: [PetGrid]? = nil
    var grids: [PetGrid] { [PetGrid(atlas: atlas, columns: columns, rows: rows)] + (sheets ?? []) }
    func cell(_ frame: Int, in clip: PetClip) -> Int {
        guard let path = clip.atlas, path != atlas else { return frame }
        return grids.prefix { $0.atlas != path }.reduce(frame) { $0 + $1.columns * $1.rows }
    }
    let clips: [String: PetClip]
    let lookDirections: [Int]?
    func clip(_ action: CompanionSpriteState) -> PetClip {
        if action == .sleeping { return clips["sleeping"] ?? clips["working"]! }
        return clips[action.rawValue]!
    }
    func validate() throws {
        let required = Set(CompanionSpriteState.allCases.filter { $0 != .sleeping }.map(\.rawValue))
        guard (schemaVersion == 1 && sheets == nil) || (schemaVersion == 2 && sheets != nil), renderer == "sprite-sheet",
              (1...256).contains(columns), (1...256).contains(rows), columns * rows <= 256,
              (1...4096).contains(frameWidth), (1...4096).contains(frameHeight),
              columns * rows * frameWidth * frameHeight <= 16_000_000,
              (0..<columns * rows).contains(posterFrame),
              required.isSubset(of: Set(clips.keys)),
              Set(clips.keys).isSubset(of: required.union(["sleeping"])) else { throw PetError.invalidDefinition }
        guard grids.count <= 32, Set(grids.map(\.atlas)).count == grids.count,
              grids.allSatisfy({ grid in
                guard Self.safePath(grid.atlas), let format = PetImageFormat(path: grid.atlas) else { return false }
                return (schemaVersion == 2 || format == .png) && (format != .gif || grid.rows == 1) &&
                    (1...256).contains(grid.columns) && (1...256).contains(grid.rows) && grid.columns * grid.rows <= 256
              }),
              grids.reduce(0, { $0 + $1.columns * $1.rows }) * frameWidth * frameHeight <= 16_000_000 else { throw PetError.invalidDefinition }
        for motion in clips.values {
          let variants = motion.variants ?? []
          guard variants.count <= 63, schemaVersion == 2 || (motion.atlas == nil && motion.variants == nil && motion.selection == nil),
                variants.allSatisfy({ $0.variants == nil && $0.selection == nil }) else { throw PetError.invalidDefinition }
          if case .fixed(let index) = motion.selection, !(0...variants.count).contains(index) { throw PetError.invalidDefinition }
          for clip in [motion] + variants {
            guard let grid = grids.first(where: { $0.atlas == (clip.atlas ?? atlas) }) else { throw PetError.invalidDefinition }
            guard (1...64).contains(clip.frames.count), clip.frames.count == clip.durationsMs.count,
                  clip.frames.allSatisfy({ (0..<grid.columns * grid.rows).contains($0) }),
                  clip.durationsMs.allSatisfy({ (16...2000).contains($0) }),
                  clip.durationsMs.reduce(0, +) <= 5000 else { throw PetError.invalidDefinition }
        }
        }
        if let lookDirections {
            guard lookDirections.count == 16, lookDirections.allSatisfy({ (0..<columns * rows).contains($0) }) else { throw PetError.invalidDefinition }
        }
    }
    static func safePath(_ path: String) -> Bool {
        path.count <= 200 && path.range(of: #"^[A-Za-z0-9_/-]+\.(?:png|gif|svg)$"#, options: .regularExpression) != nil && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
    }
}
struct PetMotionChoices {
    private var choices: [CompanionSpriteState:(at: Double, clip: PetClip)] = [:]
    mutating func choose(_ action: CompanionSpriteState, definition: PetDefinition, at now: Double) -> PetClip {
        let motion = definition.clip(action)
        let variants = motion.variants ?? []
        switch motion.selection {
        case .random where !variants.isEmpty:
            if let prior = choices[action], now - prior.at < 300 { return prior.clip }
            let selected = ([motion] + variants).randomElement()!
            choices[action] = (now, selected)
            return selected
        case .fixed(let index) where index > 0: return variants[index - 1]
        default: return motion
        }
    }
}
struct PetAssetFile: Codable { let path: String, sha256: String }
struct PetDisplayLocalization: Codable {
    struct Copy: Codable { let name: String?, description: String? }
    let defaultLocale: String
    let translations: [String: Copy]?
}
struct PetText: Codable {
    let name: String
    let description: String?
}
struct PetCatalogItem: Codable {
    var localization: PetDisplayLocalization? = nil
    var translations: [String: PetText]? = nil

    func localizedText(for language: String) -> PetText {
        let base = PetText(name: name, description: description)
        if let localization {
            guard language != localization.defaultLocale,
                  let copy = localization.translations?[language] else { return base }
            let translatedName = copy.name?.trimmingCharacters(in: .whitespacesAndNewlines)
            let translatedDescription = copy.description?.trimmingCharacters(in: .whitespacesAndNewlines)
            return PetText(name: translatedName.flatMap { $0.isEmpty ? nil : $0 } ?? name,
                           description: translatedDescription.flatMap { $0.isEmpty ? nil : $0 } ?? description)
        }
        if let translations {
            var parts = language.lowercased().split(separator: "-")
            while !parts.isEmpty {
                let tag = parts.joined(separator: "-")
                if let match = translations.first(where: { $0.key.lowercased() == tag })?.value {
                    let translatedName = match.name.trimmingCharacters(in: .whitespacesAndNewlines)
                    let translatedDescription = match.description?.trimmingCharacters(in: .whitespacesAndNewlines)
                    return PetText(name: translatedName.isEmpty ? name : translatedName,
                                   description: translatedDescription.flatMap { $0.isEmpty ? nil : $0 } ?? description)
                }
                parts.removeLast()
            }
        }
        return base
    }
    var source: String? = nil
    let id: String, name: String, version: String, contentDigest: String, status: String
    let description: String?, reason: String?, definition: PetDefinition?
    let files: [PetAssetFile]
    var key: String { id + "/" + version + "/" + contentDigest }
    func validate() throws {
        guard id.range(of: #"^[a-z][a-z0-9-]{0,63}$"#, options: .regularExpression) != nil,
              version.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$"#, options: .regularExpression) != nil,
              !name.isEmpty, name.count <= 100, ["available", "unavailable"].contains(status) else { throw PetError.invalidDefinition }
        if status == "available" {
            guard let definition, contentDigest.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
                  files.count == definition.grids.count, Set(files.map(\.path)) == Set(definition.grids.map(\.atlas)),
                  files.allSatisfy({ $0.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil }) else { throw PetError.invalidDefinition }
            try definition.validate()
        }
    }
    var assetPath: String { assetPath(for: definition?.atlas ?? "") }
    func assetPath(for path: String) -> String { "/v1/pets/" + id + "/assets/" + version + "/" + contentDigest + "/" + path }
}
struct PetCatalog: Codable {
    let petApiVersion: Int, revision: String
    let defaultPetId: String?
    let items: [PetCatalogItem]
    func validate() throws {
        guard petApiVersion == 1, items.count <= 256, Set(items.map(\.id)).count == items.count,
              items.contains(where: { $0.id == defaultPetId && $0.status == "available" }) else { throw PetError.invalidDefinition }
        for item in items { try item.validate() }
    }
}

// One immutable decoded resource is shared by the floating Pet and panel avatar.
final class PetResource {
    let item: PetCatalogItem
    let definition: PetDefinition
    let atlasData: [String:Data]
    let cells: [NSImage]
    init(item: PetCatalogItem, assets: [String:Data]) throws {
        try item.validate()
        guard item.status == "available", let definition = item.definition else { throw PetError.invalidDefinition }
        self.item = item; self.definition = definition; self.atlasData = assets
        cells = try definition.grids.flatMap { grid -> [NSImage] in
            guard let data = assets[grid.atlas], data.count <= PetFileLimits.assetBytes,
                  let format = PetImageFormat(path: grid.atlas),
                  SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == item.files.first(where: { $0.path == grid.atlas })?.sha256 else { throw PetError.invalidAsset }
            let size = NSSize(width: definition.frameWidth, height: definition.frameHeight)
            let width = grid.columns * definition.frameWidth, height = grid.rows * definition.frameHeight
            let image: CGImage
            switch format {
            case .png:
                guard data.count >= 33, data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]),
                      data[16..<20].reduce(0, { $0 * 256 + Int($1) }) == width,
                      data[20..<24].reduce(0, { $0 * 256 + Int($1) }) == height,
                      data[24] == 8, [2, 6].contains(data[25]), data[28] == 0,
                      let decoded = NSBitmapImageRep(data: data)?.cgImage else { throw PetError.invalidAsset }
                image = decoded
            case .svg:
                image = try Self.rasterizeSVG(data, width: width, height: height)
            case .gif:
                return try Self.gifFrames(data, count: grid.columns, size: size)
            }
            guard image.width == width, image.height == height else { throw PetError.invalidAsset }
            return try (0..<grid.columns * grid.rows).map { index in
                guard let cell = image.cropping(to: CGRect(x: index % grid.columns * definition.frameWidth, y: index / grid.columns * definition.frameHeight, width: definition.frameWidth, height: definition.frameHeight)) else { throw PetError.invalidAsset }
                return NSImage(cgImage: cell, size: NSSize(width: definition.frameWidth, height: definition.frameHeight))
            }
        }
    }
    // ImageIO returns the composited logical canvas, including subframes, transparency and disposal.
    // Playback uses the manifest's frame indices and durations for every format.
    private static func gifFrames(_ data: Data, count: Int, size: NSSize) throws -> [NSImage] {
        guard data.count >= 13, data.starts(with: "GIF89a".utf8) || data.starts(with: "GIF87a".utf8),
              Int(data[6]) + Int(data[7]) * 256 == Int(size.width),
              Int(data[8]) + Int(data[9]) * 256 == Int(size.height),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) == count else { throw PetError.invalidAsset }
        return try (0..<count).map { index in
            guard let image = CGImageSourceCreateImageAtIndex(source, index, nil),
                  image.width == Int(size.width), image.height == Int(size.height) else { throw PetError.invalidAsset }
            return NSImage(cgImage: image, size: size)
        }
    }
    private static func rasterizeSVG(_ data: Data, width: Int, height: Int) throws -> CGImage {
        // The catalog builder and the import endpoint validate hi harness's static SVG subset.
        // Verify the XML type and declared canvas before allocating raster pixels.
        guard let xml = String(data: data, encoding: .utf8), !xml.contains("<!DOCTYPE"),
              let root = try XMLDocument(data: data, options: [.nodeLoadExternalEntitiesNever]).rootElement(),
              root.localName == "svg", root.uri == "http://www.w3.org/2000/svg",
              root.attribute(forName: "width")?.stringValue.flatMap(Int.init) == width,
              root.attribute(forName: "height")?.stringValue.flatMap(Int.init) == height,
              let image = NSImage(data: data), image.size == NSSize(width: width, height: height),
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                  bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw PetError.invalidAsset }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        image.draw(in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let bitmap = context.makeImage() else { throw PetError.invalidAsset }
        return bitmap
    }
    static func bundled(at directory: URL) throws -> PetResource {
        let item = try JSONDecoder().decode(PetCatalogItem.self, from: Data(contentsOf: directory.appendingPathComponent("pet.json")))
        try item.validate()
        guard let definition = item.definition else { throw PetError.invalidDefinition }
        let assets = try Dictionary(uniqueKeysWithValues: definition.grids.map { ($0.atlas, try Data(contentsOf: directory.appendingPathComponent($0.atlas))) })
        return try PetResource(item: item, assets: assets)
    }
}

struct StartupPetAnimation: Codable {
    let durationsMs: [Int]
    let frames: [Data]

    static func cacheURL(collector: URL) -> URL { collector.appendingPathComponent("startup-pet.json") }

    init(resource: PetResource) throws {
        var choices = PetMotionChoices()
        let clip = choices.choose(.waiting, definition: resource.definition, at: 0)
        durationsMs = clip.durationsMs
        frames = try clip.frames.map { frame in
            guard let image = resource.cells[resource.definition.cell(frame, in: clip)].cgImage(forProposedRect: nil, context: nil, hints: nil),
                  let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                throw PetError.invalidAsset
            }
            return data
        }
    }

    func images() throws -> [NSImage] {
        guard (1...64).contains(frames.count), frames.count == durationsMs.count,
              durationsMs.allSatisfy({ (16...2000).contains($0) }),
              durationsMs.reduce(0, +) <= 5000 else { throw PetError.invalidDefinition }
        return try frames.map { frame in
            guard let image = NSImage(data: frame), image.isValid else { throw PetError.invalidAsset }
            return image
        }
    }
}
