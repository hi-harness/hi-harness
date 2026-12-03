import { decompressFrame, parseGIF } from 'gifuct-js';

/** Composite partial GIF images before exposing them to the sprite timeline for random access. */
export function decodePetGif(bytes: ArrayBuffer, width: number, height: number, count: number) {
  const gif = parseGIF(bytes);
  const images = gif.frames.filter((entry) => 'image' in entry);
  if (
    gif.lsd.width !== width ||
    gif.lsd.height !== height ||
    images.length !== count ||
    width * height * count > 16_000_000
  )
    throw new Error('Invalid Pet GIF dimensions');
  const pixels = new Uint8ClampedArray(width * height * 4);
  const frames: Uint8ClampedArray<ArrayBuffer>[] = [];
  const background = gif.gct?.[gif.lsd.backgroundColorIndex];
  function clear(left: number, top: number, w: number, h: number, transparent: boolean) {
    const color = !transparent && background ? [...background, 255] : [0, 0, 0, 0];
    for (let y = top; y < top + h; y++) {
      for (let x = left; x < left + w; x++) pixels.set(color, (y * width + x) * 4);
    }
  }
  for (const entry of images) {
    const { left, top, width: w, height: h } = entry.image.descriptor;
    if (!w || !h || left + w > width || top + h > height) throw new Error('Invalid Pet GIF frame');
    const frame = decompressFrame(entry, gif.gct, true);
    if (!frames.length && frame.transparentIndex === undefined) clear(0, 0, width, height, false);
    const prior = frame.disposalType === 3 ? pixels.slice() : undefined;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const from = (y * w + x) * 4;
        if (!frame.patch[from + 3]) continue;
        const to = ((top + y) * width + left + x) * 4;
        pixels[to] = frame.patch[from]!;
        pixels[to + 1] = frame.patch[from + 1]!;
        pixels[to + 2] = frame.patch[from + 2]!;
        pixels[to + 3] = 255;
      }
    }
    frames.push(pixels.slice());
    if (frame.disposalType === 2) clear(left, top, w, h, frame.transparentIndex !== undefined);
    else if (prior) pixels.set(prior);
  }
  return frames;
}
