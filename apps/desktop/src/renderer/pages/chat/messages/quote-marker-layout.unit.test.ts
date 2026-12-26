import assert from 'node:assert/strict';
import test from 'node:test';
import {
  layoutQuoteMarkers,
  nearbyQuoteMarker,
  quoteFirstLine,
  quoteGutter,
} from './quote-marker-layout.js';

test('annotations starting on one line stack at the right in quote order', () => {
  assert.deepEqual(layoutQuoteMarkers([43, 40, 42, 40, 100], 26, 80), [
    { index: 0, top: 14, right: 48 },
    { index: 1, top: 14, right: 32 },
    { index: 2, top: 14, right: 16 },
    { index: 3, top: 14, right: 0 },
    { index: 4, top: 74, right: 0 },
  ]);
});

test('extra annotations wrap inside the gutter without covering the next stack', () => {
  const tops = [20, 20, 20, 20, 20, 41];
  const markers = layoutQuoteMarkers(tops, 26, 100);
  assert.equal(quoteGutter(tops.length, 26), quoteGutter(4, 26));
  assert.ok(markers.every((m) => m.right + 26 < quoteGutter(tops.length, 26)));
  assert.ok(markers[4]!.top >= markers[3]!.top + 26);
  assert.ok(markers[5]!.top >= markers[4]!.top + 26);
});

test('a third quote on a different line does not move the existing stack', () => {
  const pair = layoutQuoteMarkers([40, 100], 26, 42);
  const markers = layoutQuoteMarkers([40, 100, 40], 26, 42);
  assert.deepEqual(markers, [
    { index: 0, top: pair[0]!.top, right: 16 },
    { index: 2, top: pair[0]!.top, right: 0 },
    pair[1],
  ]);
});

test('narrow margins wrap the markers instead of extending over the text', () => {
  for (const [size, width] of [
    [20, 21],
    [26, 41],
  ] as const) {
    const markers = layoutQuoteMarkers([40, 40, 40], size, width);
    assert.ok(markers.every((marker) => marker.right + size <= width));
    assert.ok(markers[1]!.top >= markers[0]!.top + size);
    assert.ok(markers[2]!.top >= markers[1]!.top + size);
  }
});

test('short quotes use the end of their first visual line, including inline fragments', () => {
  const first = { left: 0, top: 40, right: 90, bottom: 58 };
  const bold = { left: 90, top: 39, right: 110, bottom: 59 };
  const code = { left: 110, top: 42, right: 160, bottom: 57 };
  const next = { left: 0, top: 68, right: 45, bottom: 86 };
  const fragments = [first, bold, code];
  const line = { ...first, top: bold.top, right: code.right };
  assert.deepEqual(quoteFirstLine(fragments), { first: line, near: true });
  assert.deepEqual(quoteFirstLine([...fragments, next]), { first: line, near: true });
  assert.deepEqual(nearbyQuoteMarker(line, 26), { left: 147, top: 13 });
  const third = { left: 0, top: 96, right: 80, bottom: 114 };
  assert.equal(quoteFirstLine([...fragments, next, third]).near, false);
});

test('short quotes on the same line stay directly above their endpoints', () => {
  const line = { left: 0, top: 44, right: 90, bottom: 62 };
  const first = nearbyQuoteMarker(line, 26)!;
  assert.deepEqual(first, { left: 77, top: 18 });
  const second = nearbyQuoteMarker({ ...line, right: 180 }, 26, [first]);
  assert.deepEqual(second, { left: 167, top: first.top });
});

test('repeated selections move horizontally until the right boundary', () => {
  const line = { left: 0, top: 32, right: 112, bottom: 49 };
  const first = nearbyQuoteMarker(line, 26)!;
  assert.deepEqual(first, { left: 99, top: 6 });
  const second = nearbyQuoteMarker(line, 26, [first])!;
  assert.deepEqual(second, { ...first, left: 127 });
  assert.deepEqual(nearbyQuoteMarker(line, 26, [first, second]), { ...first, left: 155 });
  assert.equal(nearbyQuoteMarker(line, 26, [first, second], 160), undefined);
});
