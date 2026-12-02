#!/usr/bin/env python3
"""Standalone hi harness pet exchange tooling. No hi harness service or repository required."""
import argparse
import base64
from io import BytesIO
import json
import math
from xml.parsers import expat
from pathlib import Path
import re
import struct
import zlib
import zipfile

ACTIONS = ('idle', 'working', 'waiting', 'failed', 'review', 'greet', 'dragLeft', 'dragRight')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def integer(value, low, high):
    return type(value) is int and low <= value <= high


def manifest(root, partial=False):
    path = root / 'pet.json'
    require(not path.is_symlink() and path.stat().st_size <= 65536, 'Invalid manifest file')
    m = json.loads(path.read_text(encoding='utf-8'))
    require(set(m) <= {'id', 'kind', 'version', 'contractVersion', 'implementation', 'name', 'description', 'localization', 'translations', 'pet'}, 'Unknown manifest field')
    require(re.fullmatch(r'[a-z][a-z0-9-]{0,63}', m['id']), 'Invalid ID')
    require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}', m['version']), 'Invalid version')
    require(m['kind'] == 'pet' and integer(m['contractVersion'], 1, 1), 'Invalid contract')
    require(m['implementation'] in ('implemented', 'experimental'), 'Invalid implementation')
    def labels(value):
        require(isinstance(value['name'], str) and 1 <= len(value['name']) <= 100, 'Invalid name')
        if 'description' in value:
            require(isinstance(value['description'], str) and len(value['description']) <= 1000, 'Invalid description')
    labels(m)
    if 'localization' in m:
        localization = m['localization']
        require(isinstance(localization, dict) and set(localization) <= {'defaultLocale', 'translations'}, 'Invalid localization')
        tag = r'[a-z]{2,8}(?:-[a-zA-Z0-9]{1,8})*'
        default_locale = localization.get('defaultLocale')
        require(isinstance(default_locale, str) and len(default_locale) <= 64 and re.fullmatch(tag, default_locale), 'Invalid default locale')
        translations = localization.get('translations', {})
        require(isinstance(translations, dict), 'Invalid translations')
        for locale, copy in translations.items():
            require(len(locale) <= 64 and re.fullmatch(tag, locale), 'Invalid translation locale')
            require(isinstance(copy, dict) and set(copy) <= {'name', 'description'}, 'Invalid translated fields')
            for key, text in copy.items():
                require(isinstance(text, str) and len(text) <= (100 if key == 'name' else 1000), 'Invalid translated text')
    translations = m.get('translations', {})
    require(isinstance(translations, dict) and len(translations) <= 64, 'Invalid translations')
    seen = set()
    for tag, localized in translations.items():
        require(len(tag) <= 64 and re.fullmatch(r'[a-zA-Z]{2,3}(?:-[a-zA-Z]{4})?(?:-[a-zA-Z]{2}|-[0-9]{3})?(?:-[a-zA-Z0-9]{5,8}|-[0-9][a-zA-Z0-9]{3})*', tag), 'Invalid locale tag')
        require(tag.lower() not in seen and isinstance(localized, dict) and set(localized) <= {'name', 'description'}, 'Invalid localization')
        seen.add(tag.lower())
        labels(localized)
    p = m['pet']
    require(integer(p['schemaVersion'], 1, 2) and p['renderer'] == 'sprite-sheet', 'Invalid renderer')
    v2 = p['schemaVersion'] == 2
    allowed = {'schemaVersion', 'renderer', 'atlas', 'columns', 'rows', 'frameWidth', 'frameHeight', 'posterFrame', 'clips', 'lookDirections'}
    require(set(p) <= (allowed | {'sheets'} if v2 else allowed), 'Unknown pet field')
    for name in ('frameWidth', 'frameHeight'):
        require(integer(p[name], 1, 4096), 'Invalid frame dimensions')
    if v2:
        require(isinstance(p['sheets'], list) and len(p['sheets']) <= 31, 'Invalid sheets')
        for sheet in p['sheets']:
            require(set(sheet) == {'atlas', 'columns', 'rows'}, 'Invalid sheet fields')
    counts = {}
    for grid in [p, *p.get('sheets', [])]:
        path = grid['atlas']
        require(len(path) <= 200 and re.fullmatch(r'assets/[a-zA-Z0-9_-]+[.](png|svg|gif)', path), 'Invalid asset path')
        require(v2 or path.endswith('.png'), 'V1 requires one PNG')
        require(path not in counts, 'Duplicate sheet')
        require(integer(grid['columns'], 1, 256) and integer(grid['rows'], 1, 256), 'Invalid grid')
        count = grid['columns'] * grid['rows']
        require(count <= 256 and (not path.endswith('.gif') or grid['rows'] == 1), 'Invalid grid size')
        counts[path] = count
    require(sum(counts.values()) * p['frameWidth'] * p['frameHeight'] <= 16000000, 'Pixel budget exceeded')
    count = counts[p['atlas']]
    require(integer(p['posterFrame'], 0, count - 1), 'Invalid poster')
    actions = set(p['clips'])
    required_actions = set(ACTIONS)
    require(actions and actions <= required_actions | {'sleeping'}, 'Unknown or missing action')
    require(partial or required_actions <= actions, 'Delivery requires all eight base actions')
    for motion in p['clips'].values():
        fields = {'frames', 'durationsMs'}
        require(set(motion) <= (fields | {'atlas', 'selection', 'variants'} if v2 else fields), 'Invalid motion fields')
        variants = motion.get('variants', [])
        require(isinstance(variants, list) and len(variants) <= 63, 'Invalid variants')
        require(motion.get('selection', 0) == 'random' or integer(motion.get('selection', 0), 0, len(variants)), 'Invalid selection')
        for index, clip in enumerate([motion, *variants]):
            if index:
                require(set(clip) <= fields | {'atlas'}, 'Invalid variant fields')
            source = clip.get('atlas', p['atlas'])
            require(source in counts, 'Undeclared sheet')
            frames, times = clip['frames'], clip['durationsMs']
            require(isinstance(frames, list) and isinstance(times, list) and 1 <= len(frames) <= 64 and len(frames) == len(times), 'Invalid clip length')
            require(all(integer(f, 0, counts[source] - 1) for f in frames), 'Frame index out of bounds')
            require(all(integer(t, 16, 2000) for t in times) and sum(times) <= 5000, 'Invalid duration')
    if 'lookDirections' in p:
        require(isinstance(p['lookDirections'], list) and len(p['lookDirections']) == 16 and all(integer(f, 0, count - 1) for f in p['lookDirections']), 'Invalid look directions')
    return m


def validate_png(data, width, height):
    require(data[:8] == b'\x89PNG\r\n\x1a\n', 'Not PNG')
    offset, chunks, header, ended = 8, [], None, False
    while offset + 12 <= len(data):
        size = struct.unpack_from('>I', data, offset)[0]
        require(offset + size + 12 <= len(data), 'Truncated PNG')
        kind = data[offset + 4:offset + 8]
        payload = data[offset + 8:offset + 8 + size]
        require(zlib.crc32(kind + payload) == struct.unpack_from('>I', data, offset + 8 + size)[0], 'PNG CRC mismatch')
        require(kind != b'acTL', 'APNG not supported')
        if kind == b'IHDR':
            require(offset == 8 and size == 13, 'Invalid PNG header')
            header = struct.unpack('>IIBBBBB', payload)
        elif kind == b'IDAT':
            chunks.append(payload)
        offset += size + 12
        if kind == b'IEND':
            ended = size == 0 and offset == len(data)
            break
    require(ended and header and chunks, 'Incomplete PNG')
    w, h, depth, color, compression, filtering, interlace = header
    require(w == width and h == height, 'PNG/grid dimensions differ')
    require(depth == 8 and color in (2, 6) and (compression, filtering, interlace) == (0, 0, 0), 'PNG must be non-interlaced 8-bit RGB/RGBA')
    stride = w * (4 if color == 6 else 3) + 1
    decoder = zlib.decompressobj()
    pixels = decoder.decompress(b''.join(chunks), stride * h + 1)
    require(len(pixels) == stride * h and decoder.eof and not decoder.unused_data, 'Invalid PNG pixel stream')
    require(all(pixels[row * stride] <= 4 for row in range(h)), 'Invalid PNG filter')


NUMBER = r'[+-]?(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)(?:[eE][+-]?[0-9]+)?'
SVG_VALUES = {
    'fill-rule': r'nonzero|evenodd', 'stroke-linecap': r'butt|round|square',
    'stroke-linejoin': r'miter|round|bevel',
    'fill': r'#[a-fA-F0-9]{3,4}|#[a-fA-F0-9]{6}|#[a-fA-F0-9]{8}|[a-zA-Z]+',
    'd': r'[MmZzLlHhVvCcSsQqTtAaEe0-9+.,\s-]+', 'points': r'[0-9\s,.+eE-]+',
    'transform': r'(?:\s*(?:matrix|translate|scale|rotate|skewX|skewY)\s*[(][0-9\s,.+eE-]+[)]\s*)+',
}
SVG_VALUES['stroke'] = SVG_VALUES['fill']
SVG_NUMBERS = set('x y x1 y1 x2 y2 cx cy r rx ry width height opacity fill-opacity stroke-opacity stroke-width'.split())


def validate_svg(data, width, height):
    require(len(data) <= 1024 * 1024, 'SVG exceeds 1 MiB')
    depth = nodes = 0
    parser = expat.ParserCreate()
    def invalid(*_):
        raise ValueError('Unsupported SVG content')
    def start(tag, attrs):
        nonlocal depth, nodes
        depth += 1
        nodes += 1
        require(nodes <= 4096 and depth <= 32, 'SVG is too complex')
        if depth == 1:
            require(tag == 'svg' and attrs.pop('xmlns', '') == 'http://www.w3.org/2000/svg', 'Invalid SVG root')
            for key, expected in [('width', width), ('height', height)]:
                value = attrs.pop(key, '')
                require(re.fullmatch(r'[0-9]+', value) and int(value) == expected, 'SVG/grid dimensions differ')
            if 'viewBox' in attrs:
                values = re.split(r'[\s,]+', attrs.pop('viewBox').strip())
                require(len(values) == 4 and all(re.fullmatch(NUMBER, n) and math.isfinite(float(n)) for n in values) and float(values[2]) > 0 and float(values[3]) > 0, 'Invalid SVG viewBox')
        else:
            require(tag in {'g','path','rect','circle','ellipse','line','polyline','polygon'}, 'Unsupported SVG element')
        for key, value in attrs.items():
            if key in SVG_NUMBERS:
                require(re.fullmatch(NUMBER, value) and math.isfinite(float(value)), 'Invalid SVG number')
            else:
                require(key in SVG_VALUES and re.fullmatch(SVG_VALUES[key], value), 'Unsupported SVG attribute')
    def end(_):
        nonlocal depth
        depth -= 1
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = lambda s: require(not s.strip(), 'Unexpected SVG text')
    parser.StartDoctypeDeclHandler = parser.StartCdataSectionHandler = parser.ProcessingInstructionHandler = invalid
    parser.XmlDeclHandler = lambda version, encoding, standalone: require(not encoding or encoding.lower() == 'utf-8', 'SVG must use UTF-8')
    parser.Parse(data.decode('utf-8'), True)


def validate_gif(data, width, height, frames):
    require(data[:6] in (b'GIF87a', b'GIF89a') and len(data) >= 14, 'Invalid GIF header')
    require(struct.unpack_from('<HH', data, 6) == (width, height), 'GIF dimensions differ')
    def colors(flags):
        return 2 << (flags & 7) if flags & 128 else 0
    palette = colors(data[10])
    offset = 13 + palette * 3
    blocks = count = 0
    def take(n):
        nonlocal offset
        require(offset + n <= len(data), 'Truncated GIF')
        start = offset
        offset += n
        return memoryview(data)[start:offset]
    def sections():
        nonlocal blocks
        parts = []
        while True:
            size = take(1)[0]
            if not size:
                return b''.join(parts)
            blocks += 1
            require(blocks <= 65536, 'Too many GIF blocks')
            parts.append(take(size))
    while offset < len(data):
        tag = take(1)[0]
        if tag == 0x3b:
            require(count == frames and offset == len(data), 'GIF frame count or trailer differs')
            return
        if tag == 0x21:
            label = take(1)[0]
            if label == 0xf9:
                control = take(6)
                require(control[0] == 4 and control[1] >> 2 <= 3 and control[5] == 0, 'Invalid GIF control')
            elif label == 0xff:
                require(take(12)[0] == 11, 'Invalid GIF extension')
                sections()
            else:
                require(label == 0xfe, 'Unsupported GIF extension')
                sections()
            continue
        count += 1
        require(tag == 0x2c and count <= frames, 'Unexpected GIF image')
        x, y, w, h, flags = struct.unpack('<HHHHB', take(9))
        require(w > 0 and h > 0 and x + w <= width and y + h <= height and not flags & 24, 'Invalid GIF rectangle')
        local = colors(flags)
        require(local or palette, 'Missing GIF palette')
        take(local * 3)
        minimum = take(1)[0]
        require(2 <= minimum <= 8, 'Invalid GIF code width')
        compressed = sections()
        clear = 1 << minimum
        end = clear + 1
        lengths = [1] * clear + [0] * (4096 - clear)
        bits, available, previous = minimum + 1, end + 1, 0
        bit = pixels = 0
        while bit + bits <= len(compressed) * 8:
            pos = bit // 8
            word = int.from_bytes(compressed[pos:pos+3], 'little')
            code = word >> (bit % 8) & ((1 << bits) - 1)
            bit += bits
            if code == clear:
                bits, available, previous = minimum + 1, end + 1, 0
                continue
            if code == end:
                require(pixels == w * h, 'Invalid GIF pixel count')
                break
            require(code <= available and (previous or code < clear) and (code >= clear or code < (local or palette)), 'Invalid GIF code')
            size = previous + 1 if code == available else lengths[code]
            pixels += size
            require(pixels <= w * h, 'GIF exceeds declared size')
            if previous and available < 4096:
                lengths[available] = previous + 1
                available += 1
                if available == 1 << bits and bits < 12:
                    bits += 1
            previous = size
        else:
            raise ValueError('Missing GIF end code')
    raise ValueError('Missing GIF trailer')


def gif_frames(data, width, height, columns):
    try:
        from PIL import Image
    except ImportError as error:
        raise ValueError('GIF authoring and preview require Python with Pillow installed') from error
    with Image.open(BytesIO(data)) as image:
        require(image.format == 'GIF' and image.size == (width, height) and image.n_frames == columns, 'GIF dimensions or frame count differ')
        for index in range(columns):
            image.seek(index)
            require(image.size == (width, height), 'GIF frame exceeds logical canvas')
            yield image.convert('RGBA')


def validate(root, partial=False):
    m = manifest(root, partial)
    p = m['pet']
    assets = {}
    size = 0
    for grid in [p, *p.get('sheets', [])]:
        name = grid['atlas']
        path = root / name
        require(not path.is_symlink() and not path.parent.is_symlink() and path.is_file(), 'Missing or linked asset')
        size += path.stat().st_size
        require(size <= 8 * 1024 * 1024, 'Assets exceed 8 MiB')
        data = path.read_bytes()
        w, h = p['frameWidth'], p['frameHeight']
        if name.endswith('.gif'):
            validate_gif(data, w, h, grid['columns'])
        elif name.endswith('.svg'):
            validate_svg(data, grid['columns'] * w, grid['rows'] * h)
        else:
            validate_png(data, grid['columns'] * w, grid['rows'] * h)
        assets[name] = data
    return m, assets


def assemble(root, frames, partial=False):
    from PIL import Image
    m = manifest(root, partial)
    p = m['pet']
    require(p['atlas'].endswith('.png'), 'assemble writes a primary PNG atlas')
    atlas = Image.new('RGBA', (p['columns'] * p['frameWidth'], p['rows'] * p['frameHeight']))
    for i in range(p['columns'] * p['rows']):
        with Image.open(frames / f'{i:03}.png') as frame:
            require(frame.size == (p['frameWidth'], p['frameHeight']), f'Frame {i} dimensions differ')
            atlas.paste(frame.convert('RGBA'), ((i % p['columns']) * p['frameWidth'], (i // p['columns']) * p['frameHeight']))
    asset = root / p['atlas']
    require(not asset.is_symlink() and not asset.parent.is_symlink(), 'Linked assets not allowed')
    asset.parent.mkdir(parents=True, exist_ok=True)
    atlas.save(asset)
    validate(root, partial)


def preview(root, output, partial=False):
    m, assets = validate(root, partial)
    p = m['pet']
    media = {}
    def uri(mime, content):
        return 'data:image/' + mime + ';base64,' + base64.b64encode(content).decode()
    for grid in [p, *p.get('sheets', [])]:
        name = grid['atlas']
        if name.endswith('.gif'):
            images = []
            for frame in gif_frames(assets[name], p['frameWidth'], p['frameHeight'], grid['columns']):
                stream = BytesIO()
                frame.save(stream, 'PNG')
                images.append(uri('png', stream.getvalue()))
            media[name] = images
        else:
            media[name] = uri('svg+xml' if name.endswith('.svg') else 'png', assets[name])
    template = Path(__file__).with_name('preview.html').read_text(encoding='utf-8')
    payload = json.dumps({'manifest': m, 'media': media}, ensure_ascii=True).replace('<', r'\u003c')
    page = re.sub(r'(<script[^>]* id="bundle"[^>]*>).*?(</script>)', lambda match: match[1] + payload + match[2], template, count=1, flags=re.S)
    output.write_text(page, encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['styles', 'assemble', 'validate', 'preview', 'pack'])
    parser.add_argument('root', nargs='?', type=Path)
    parser.add_argument('target', nargs='?', type=Path)
    parser.add_argument('--partial', action='store_true', help='Allow incomplete actions for assemble/preview only')
    args = parser.parse_args()
    require(not args.partial or args.command in ('assemble', 'preview'), '--partial is only for trial assembly/preview')
    if args.command == 'styles':
        for path in sorted((Path(__file__).resolve().parent.parent / 'references/styles').glob('*.md')):
            lines = path.read_text(encoding='utf-8').splitlines()
            print(f'{path.stem}: {lines[0].lstrip("# ")} — {next((s for s in lines[1:] if s.strip()), "")}')
        return
    require(args.root is not None, 'Package directory required')
    if args.command == 'assemble':
        require(args.target is not None, 'Frames directory required')
        assemble(args.root, args.target, args.partial)
    elif args.command == 'preview':
        require(args.target is not None, 'HTML output path required')
        preview(args.root, args.target, args.partial)
    else:
        m, assets = validate(args.root)
        if args.command == 'pack':
            require(args.target is not None and args.target.resolve() not in [(args.root / name).resolve() for name in ['pet.json', *assets]], 'Separate ZIP output path required')
            with zipfile.ZipFile(args.target, 'w', compression=zipfile.ZIP_STORED) as archive:
                archive.write(args.root / 'pet.json', 'pet.json')
                for path, data in assets.items():
                    archive.writestr(path, data)
    print('Format validated. Visual quality and host behavior require separate inspection.')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, ImportError, zlib.error, struct.error, expat.ExpatError) as error:
        raise SystemExit(str(error))
