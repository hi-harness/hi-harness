const stackLimit = 4;
const step = 16;

type Fragment = { top: number; bottom: number; left: number; right: number };

// A single visual line can contain separate rectangles for links, bold text and code.
export function quoteFirstLine(rects: Iterable<Fragment>) {
  let first: Fragment | undefined;
  let bottom = 0;
  let lines = 0;
  for (const rect of rects) {
    if (rect.right <= rect.left || rect.bottom <= rect.top) continue;
    if (!first || rect.top >= bottom) {
      if (++lines === 3) return { first, near: false };
      first ??= { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right };
      bottom = rect.bottom;
    } else {
      bottom = Math.min(bottom, rect.bottom);
      if (lines === 1) {
        first.top = Math.min(first.top, rect.top);
        first.right = Math.max(first.right, rect.right);
      }
    }
  }
  return { first, near: true };
}

type Marker = { left: number; top: number };

export function nearbyQuoteMarker(
  first: Fragment,
  size: number,
  placed: readonly Marker[] = [],
  right = Infinity,
) {
  const top = first.top - size;
  const spacing = size + 2;
  for (let i = 0; i < stackLimit; i++) {
    const left = first.right - size / 2 + i * spacing;
    if (left + size > right) break;
    if (!placed.some((m) => Math.abs(m.left - left) < spacing && Math.abs(m.top - top) < spacing))
      return { left, top };
  }
}

export function layoutQuoteMarkers(tops: number[], size: number, availableWidth: number) {
  const columns = Math.max(1, Math.min(stackLimit, 1 + Math.floor((availableWidth - size) / step)));
  const lines: { top: number; indices: number[] }[] = [];
  // Inline code and prose can start a few pixels apart on the same line.
  for (const [index, top] of [...tops.entries()].sort((a, b) => a[1] - b[1])) {
    const last = lines.at(-1);
    if (last && top - last.top < 9) last.indices.push(index);
    else lines.push({ top, indices: [index] });
  }

  const result: { index: number; top: number; right: number }[] = [];
  let nextTop = -Infinity;
  for (const line of lines) {
    line.indices.sort((a, b) => a - b);
    let top = Math.max(nextTop, Math.round(line.top) - size);
    for (let start = 0; start < line.indices.length; start += columns) {
      const stack = line.indices.slice(start, start + columns);
      stack.forEach((index, i) => {
        result.push({ index, top, right: (stack.length - 1 - i) * step });
      });
      top += size + 2;
    }
    nextTop = top;
  }
  return result;
}

// Keep the floating comment editor clear of the markers.
export function quoteGutter(count: number, size: number) {
  return size + (Math.min(count, stackLimit) - 1) * step + 8;
}
