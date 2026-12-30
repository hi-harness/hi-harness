import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleMessageBounds } from './chat-pet-overlap.js';

test('reports just the visible parts of chat bubbles to the desktop pet', () => {
  const viewport = { left: 20, top: 40, right: 500, bottom: 400 };
  assert.deepEqual(
    visibleMessageBounds(viewport, [
      { left: 40, top: 0, right: 450, bottom: 30 },
      { left: 5, top: 20, right: 460, bottom: 90 },
      { left: 300, top: 360, right: 510, bottom: 440 },
    ]),
    [
      { left: 20, top: 40, right: 460, bottom: 90 },
      { left: 300, top: 360, right: 500, bottom: 400 },
    ],
  );
});

test('clips partially covered bubbles and ignores messages behind the composer', () => {
  const viewport = { left: 0, top: 28, right: 640, bottom: 480 };
  const messages = [
    { left: 24, top: 300, right: 510, bottom: 390 },
    { left: 24, top: 400, right: 460, bottom: 435 },
  ];
  assert.deepEqual(visibleMessageBounds(viewport, messages, 350), [
    { left: 24, top: 300, right: 510, bottom: 350 },
  ]);
  assert.deepEqual(visibleMessageBounds(viewport, messages, 300), []);
});
