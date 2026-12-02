#!/usr/bin/env python3
"""Split a regular grid or normalize a complete frame set with one shared transform."""
import argparse
import json
from pathlib import Path
from PIL import Image


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['split', 'normalize', 'report'])
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--columns', type=int)
    parser.add_argument('--rows', type=int)
    parser.add_argument('--size', type=int, default=320)
    parser.add_argument('--occupancy', type=float, default=0.9)
    args = parser.parse_args()
    if args.command == 'split':
        if not args.columns or not args.rows or min(args.columns, args.rows) < 1:
            parser.error('split requires positive --columns and --rows')
        with Image.open(args.source) as source:
            if source.width % args.columns or source.height % args.rows:
                parser.error('grid dimensions must divide image dimensions exactly')
            args.output.mkdir(parents=True, exist_ok=True)
            w, h = source.width // args.columns, source.height // args.rows
            for i in range(args.columns * args.rows):
                x, y = i % args.columns * w, i // args.columns * h
                source.crop((x, y, x + w, y + h)).convert('RGBA').save(args.output / f'{i:03}.png')
        return
    paths = sorted(args.source.glob('*.png'))
    if not paths:
        parser.error('no PNG frames')
    frames = []
    for path in paths:
        with Image.open(path) as source:
            frames.append(source.convert('RGBA'))
    if len({frame.size for frame in frames}) != 1:
        parser.error('all frames must use the same canvas')
    boxes = [frame.getchannel('A').point(lambda a: 255 if a >= 16 else 0).getbbox() for frame in frames]
    if any(box is None for box in boxes):
        parser.error('empty visible frame')
    records = []
    for path, frame, box in zip(paths, frames, boxes):
        alpha = frame.getchannel('A')
        records.append({'file': path.name, 'bounds': box,
                        'widthRatio': (box[2] - box[0]) / frame.width,
                        'heightRatio': (box[3] - box[1]) / frame.height,
                        'opaqueCanvas': alpha.getextrema()[0] == 255,
                        'touchesEdge': box[0] == 0 or box[1] == 0 or box[2] == frame.width or box[3] == frame.height})
    if args.command == 'report':
        args.output.write_text(json.dumps({'frames': records, 'note': 'Bounds include props and pose extension; inspect head/body scale visually.'}, indent=2))
        return
    if not 0 < args.occupancy <= 1 or args.size < 1:
        parser.error('require positive size and occupancy in (0,1]')
    if any(record['opaqueCanvas'] for record in records):
        parser.error('opaque canvas: regenerate with transparency before normalization')
    # A single union and resize preserve relative size and position across all actions.
    union = (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))
    factor = args.size * args.occupancy / max(union[2] - union[0], union[3] - union[1])
    size = (max(1, round((union[2] - union[0]) * factor)), max(1, round((union[3] - union[1]) * factor)))
    args.output.mkdir(parents=True, exist_ok=True)
    for path, frame in zip(paths, frames):
        canvas = Image.new('RGBA', (args.size, args.size))
        sprite = frame.crop(union).resize(size, Image.Resampling.LANCZOS)
        canvas.paste(sprite, ((args.size - size[0]) // 2, (args.size - size[1]) // 2))
        canvas.save(args.output / path.name)


if __name__ == '__main__':
    main()
