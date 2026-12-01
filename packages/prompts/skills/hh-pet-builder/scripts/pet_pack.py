#!/usr/bin/env python3
"""Standalone hi harness pet exchange tooling. No hi harness service or repository required."""
import argparse
import base64
import json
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
    require(set(m) <= {'id', 'kind', 'version', 'contractVersion', 'implementation', 'name', 'description', 'localization', 'pet'}, 'Unknown manifest field')
    require(re.fullmatch(r'[a-z][a-z0-9-]{0,63}', m['id']), 'Invalid ID')
    require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}', m['version']), 'Invalid version')
    require(m['kind'] == 'pet' and type(m['contractVersion']) is int and m['contractVersion'] == 1, 'Invalid contract')
    require(m['implementation'] in ('implemented', 'experimental'), 'Invalid implementation')
    require(isinstance(m['name'], str) and 1 <= len(m['name']) <= 100, 'Invalid name')
    if 'description' in m:
        require(isinstance(m['description'], str) and len(m['description']) <= 1000, 'Invalid description')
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
    p = m['pet']
    require(set(p) <= {'schemaVersion', 'renderer', 'atlas', 'columns', 'rows', 'frameWidth', 'frameHeight', 'posterFrame', 'clips', 'lookDirections'}, 'Unknown pet field')
    require(type(p['schemaVersion']) is int and p['schemaVersion'] == 1 and p['renderer'] == 'sprite-sheet', 'Invalid renderer')
    require(re.fullmatch(r'assets/[a-zA-Z0-9_-]+\.png', p['atlas']), 'Invalid atlas path')
    for name in ('columns', 'rows'):
        require(integer(p[name], 1, 256), 'Invalid grid')
    for name in ('frameWidth', 'frameHeight'):
        require(integer(p[name], 1, 4096), 'Invalid frame dimensions')
    count = p['columns'] * p['rows']
    require(count <= 256 and count * p['frameWidth'] * p['frameHeight'] <= 16000000, 'Atlas exceeds limits')
    require(integer(p['posterFrame'], 0, count - 1), 'Invalid poster')
    actions = set(p['clips'])
    required_actions = set(ACTIONS)
    require(actions and actions <= required_actions | {'sleeping'}, 'Unknown or missing action')
    require(partial or required_actions <= actions, 'Delivery requires all eight base actions')
    for clip in p['clips'].values():
        require(set(clip) == {'frames', 'durationsMs'}, 'Invalid clip fields')
        frames, times = clip['frames'], clip['durationsMs']
        require(isinstance(frames, list) and isinstance(times, list) and 1 <= len(frames) <= 64 and len(frames) == len(times), 'Invalid clip length')
        require(all(integer(f, 0, count - 1) for f in frames), 'Frame index out of bounds')
        require(all(integer(t, 16, 2000) for t in times) and sum(times) <= 5000, 'Invalid duration')
    if 'lookDirections' in p:
        require(isinstance(p['lookDirections'], list) and len(p['lookDirections']) == 16 and all(integer(f, 0, count - 1) for f in p['lookDirections']), 'Invalid look directions')
    return m


def validate(root, partial=False):
    m = manifest(root, partial)
    p = m['pet']
    asset = root / p['atlas']
    require(not asset.is_symlink() and not asset.parent.is_symlink(), 'Linked assets not allowed')
    require(asset.stat().st_size <= 8 * 1024 * 1024, 'PNG exceeds 8 MiB')
    data = asset.read_bytes()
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
    require(w == p['columns'] * p['frameWidth'] and h == p['rows'] * p['frameHeight'], 'PNG/grid dimensions differ')
    require(depth == 8 and color in (2, 6) and (compression, filtering, interlace) == (0, 0, 0), 'PNG must be non-interlaced 8-bit RGB/RGBA')
    stride = w * (4 if color == 6 else 3) + 1
    decoder = zlib.decompressobj()
    pixels = decoder.decompress(b''.join(chunks), stride * h + 1)
    require(len(pixels) == stride * h and decoder.eof and not decoder.unused_data, 'Invalid PNG pixel stream')
    require(all(pixels[row * stride] <= 4 for row in range(h)), 'Invalid PNG filter')
    return m, data


def assemble(root, frames, partial=False):
    from PIL import Image
    m = manifest(root, partial)
    p = m['pet']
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
    m, png = validate(root, partial)
    # JSON is embedded as base64, so user-controlled names cannot terminate script elements.
    encoded = base64.b64encode(json.dumps(m).encode()).decode()
    page = '''<!doctype html><meta charset="utf-8"><title>Pet preview</title>
<style>body{font:16px system-ui;padding:24px}canvas{max-width:100%;border:1px solid #999}button,select{margin:8px;padding:8px}</style>
<h1 id="name"></h1><select id="action" aria-label="动作"></select>
<select id="scale" aria-label="缩放"><option value="0.25">25%</option><option value="1" selected>100%</option><option value="2.5">250%</option><option value="5">500%</option></select>
<select id="look" aria-label="注视方向"><option value="">播放动作</option></select><button id="pause">暂停</button><button id="step">下一帧</button><span id="frame"></span><button id="bg">切换背景</button><p>逐动作检查角色一致性、循环与透明边缘；此预览不代表宿主已验收。</p><canvas id="view"></canvas>
<script>
const m=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('MANIFEST'),c=>c.charCodeAt(0)))),p=m.pet;
document.getElementById('name').textContent=m.name;
const action=document.getElementById('action'),scale=document.getElementById('scale'),canvas=document.getElementById('view'),ctx=canvas.getContext('2d');
for(const name of Object.keys(p.clips)){const o=document.createElement('option');o.value=name;o.textContent=name;action.append(o);}
const look=document.getElementById('look');
for(const [i,f] of (p.lookDirections||[]).entries()){const o=document.createElement('option');o.value=f;o.textContent=`${i*22.5}°`;look.append(o);}
look.hidden=!p.lookDirections;
let start=performance.now(),dark=false,paused=false,elapsed=0;
document.getElementById('pause').onclick=()=>{if(!paused)elapsed=performance.now()-start;else start=performance.now()-elapsed;paused=!paused;document.getElementById('pause').textContent=paused?'播放':'暂停';};
document.getElementById('step').onclick=()=>{const c=p.clips[action.value],total=c.durationsMs.reduce((a,b)=>a+b,0);let t=(paused?elapsed:performance.now()-start)%total,i=0;while(t>=c.durationsMs[i])t-=c.durationsMs[i++];elapsed=c.durationsMs.slice(0,i+1).reduce((a,b)=>a+b,0)%total;paused=true;look.value='';document.getElementById('pause').textContent='播放';};
action.onchange=()=>{start=performance.now();elapsed=0;look.value='';};document.getElementById('bg').onclick=()=>dark=!dark;
const img=new Image();img.src='data:image/png;base64,PNG';
function draw(now){const clip=p.clips[action.value],total=clip.durationsMs.reduce((a,b)=>a+b,0);let t=(paused?elapsed:now-start)%total,i=0;while(t>=clip.durationsMs[i])t-=clip.durationsMs[i++];const f=look.value===''?clip.frames[i]:Number(look.value);document.getElementById('frame').textContent=`帧 ${f}`;canvas.width=Math.round(p.frameWidth*Number(scale.value));canvas.height=Math.round(p.frameHeight*Number(scale.value));ctx.fillStyle=dark?'#222':'#eee';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,(f%p.columns)*p.frameWidth,Math.floor(f/p.columns)*p.frameHeight,p.frameWidth,p.frameHeight,0,0,canvas.width,canvas.height);requestAnimationFrame(draw);}img.onload=()=>requestAnimationFrame(draw);
</script>'''
    output.write_text(page.replace('MANIFEST', encoded).replace('PNG', base64.b64encode(png).decode()), encoding='utf-8')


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
        m, png = validate(args.root)
        if args.command == 'pack':
            require(args.target is not None and args.target.resolve() not in [(args.root / 'pet.json').resolve(), (args.root / m['pet']['atlas']).resolve()], 'Separate ZIP output path required')
            with zipfile.ZipFile(args.target, 'w', compression=zipfile.ZIP_STORED) as archive:
                archive.writestr('pet.json', json.dumps(m, ensure_ascii=False, indent=2))
                archive.writestr(m['pet']['atlas'], png)
    print('Format validated. Visual quality and host behavior require separate inspection.')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, ImportError, zlib.error, struct.error) as error:
        raise SystemExit(str(error))
