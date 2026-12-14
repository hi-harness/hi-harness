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
