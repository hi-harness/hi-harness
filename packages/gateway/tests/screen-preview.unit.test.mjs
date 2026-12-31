import assert from 'node:assert/strict';
import test from 'node:test';
import { ScreenPreviewReceiver } from '../dist/screen-preview.js';

function previewMetadata() {
  return {
    frameSeq: 1,
    capturedAt: Date.now(),
    ttlMs: 3000,
    rttMs: 0,
    droppedOrSkippedCount: 0,
    currentResolution: 720,
    currentQuality: 'balanced',
    currentColor: 'color',
    currentFps: 1,
    intervalMs: 1000,
    width: 720,
    height: 1558,
    pointWidth: 390,
    pointHeight: 844,
    orientation: 1,
  };
}

const image = { mimeType: 'image/jpeg', data: 'YWJj' };

test('the preview receiver rejects expired, duplicate and out-of-order frames and expires static images', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  t.mock.method(performance, 'now', () => Date.now());
  const receiver = new ScreenPreviewReceiver();
  const metadata = previewMetadata();
  const full = { ...metadata, frameSeq: 3, unchanged: false, image };
  const heartbeat = { ...metadata, unchanged: true };
  assert.equal(receiver.accept(heartbeat), false);
  assert.equal(receiver.accept(full), true);
  assert.equal(receiver.accept({ ...full, frameSeq: 2, image: { ...image, data: 'MTIz' } }), false);
  assert.equal(receiver.accept({ ...full, frameSeq: 4, capturedAt: 1 }), false);
  assert.equal(receiver.accept({ ...full, frameSeq: 4, capturedAt: Date.now() + 2000 }), false);
  assert.equal(receiver.accept({ ...full, frameSeq: 4, unchanged: true }), false);
  assert.equal(receiver.read(0).frameSeq, 3);
  assert.equal(receiver.read(0).image.data, image.data);
  assert.equal(receiver.read(3).error, 'no_new_frame');
  t.mock.timers.tick(2000);
  assert.equal(receiver.accept({ ...heartbeat, frameSeq: 4, capturedAt: Date.now() }), true);
  assert.equal(receiver.accept({ ...full, frameSeq: 4 }), false);
  t.mock.timers.tick(1500);
  assert.equal(receiver.read(3).unchanged, true);
  assert.equal(receiver.read(3).image, undefined);
  assert.deepEqual(receiver.read().image, image);
  t.mock.timers.tick(1500);
  assert.equal(receiver.read().error, 'preview_unavailable');
  assert.equal(receiver.accept({ ...heartbeat, frameSeq: 5, capturedAt: Date.now() }), false);
  assert.equal(receiver.accept({ ...full, frameSeq: 5, capturedAt: Date.now() }), true);
  receiver.clear();
  assert.equal(receiver.read().error, 'preview_unavailable');
  assert.equal(receiver.accept({ ...full, frameSeq: 3, capturedAt: Date.now() }), false);
});

test('legacy previews use a per-connection clock offset and keep the remaining TTL across wall clock jumps', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const initial = Date.now();
  const readers = [-60_000, 60_000, 0].map((skew) => {
    const receiver = new ScreenPreviewReceiver();
    const frame = { ...previewMetadata(), capturedAt: initial + skew, unchanged: false, image };
    assert.equal(receiver.accept(frame), true);
    assert.equal(receiver.read().capturedAt, initial);
    return { receiver, frame };
  });

  t.mock.timers.setTime(initial + 300_000);
  elapsed = 2000;
  for (const { receiver, frame } of readers) {
    assert.equal(receiver.read().ok, true);
    const heartbeat = {
      ...previewMetadata(),
      frameSeq: 2,
      capturedAt: frame.capturedAt + 1500,
      unchanged: true,
    };
    assert.equal(receiver.accept(heartbeat), true);
    assert.equal(receiver.read().capturedAt, initial + 1500);
    assert.deepEqual(receiver.read().image, image);
  }

  t.mock.timers.setTime(1);
  elapsed = 4500;
  for (const { receiver, frame } of readers) {
    assert.equal(receiver.read().error, 'preview_unavailable');
    assert.equal(receiver.accept({ ...frame, frameSeq: 3 }), false);
    assert.equal(
      receiver.accept({ ...frame, frameSeq: 3, capturedAt: frame.capturedAt + elapsed }),
      true,
    );
    receiver.clear();
  }
});

test('a sender clock step can recover without treating an isolated outlier as a fresh image', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  for (const skew of [-60_000, 60_000]) {
    const receiver = new ScreenPreviewReceiver();
    const frame = { ...previewMetadata(), unchanged: false, image };
    assert.equal(receiver.accept(frame), true);
    const shifted = (frameSeq) => ({ ...frame, frameSeq, capturedAt: Date.now() + skew });
    assert.equal(receiver.accept(shifted(2)), false);
    assert.equal(receiver.read().frameSeq, 1);
    t.mock.timers.tick(1000);
    assert.equal(receiver.accept(shifted(3)), true);
    assert.equal(receiver.read().capturedAt, Date.now());
    receiver.clear();
  }
});

test('a clock-aligned first frame does not regain time spent in transit', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const receiver = new ScreenPreviewReceiver();
  const frame = { ...previewMetadata(), unchanged: false, image };
  t.mock.timers.tick(2500);
  assert.equal(receiver.accept(frame), true);
  assert.equal(receiver.read().capturedAt, frame.capturedAt);
  t.mock.timers.tick(500);
  assert.equal(receiver.read().error, 'preview_unavailable');

  const delayed = new ScreenPreviewReceiver();
  const first = { ...frame, capturedAt: Date.now() };
  t.mock.timers.tick(first.ttlMs);
  assert.equal(delayed.accept(first), false);
  assert.equal(delayed.read().error, 'preview_unavailable');
  assert.equal(delayed.accept({ ...frame, capturedAt: Date.now(), frameSeq: 2 }), true);
  delayed.clear();
});

test('a legacy stream started long after negotiation recovers from a persistently slow clock', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const receiver = new ScreenPreviewReceiver();
  t.mock.timers.tick(60_000);
  const frame = { ...previewMetadata(), capturedAt: Date.now() - 5000, unchanged: false, image };
  assert.equal(receiver.accept(frame), false);
  assert.equal(receiver.accept(frame), false);
  t.mock.timers.tick(1000);
  assert.equal(
    receiver.accept({ ...frame, frameSeq: 2, capturedAt: frame.capturedAt + 1000 }),
    true,
  );
  assert.equal(receiver.read().capturedAt, Date.now());
  receiver.clear();
});

test('video remains opt-in, accepts optional metadata and recovers missing references', (t) => {
  const select = t.mock.fn();
  const reader = new ScreenPreviewReceiver(select);
  t.after(() => reader.clear());
  const meta = {
    capturedAt: Date.now(),
    ttlMs: 3000,
    rttMs: 0,
    droppedOrSkippedCount: 0,
    currentResolution: 720,
    currentQuality: 'balanced',
    currentColor: 'color',
    currentFps: 5,
    intervalMs: 200,
    width: 720,
    height: 1278,
    pointWidth: 390,
    pointHeight: 844,
    orientation: 1,
  };
  const unit = (frameSeq, keyFrame) => ({
    ...meta,
    frameSeq,
    unchanged: false,
    optional: true,
    video: { codec: 'hevc', keyFrame, ptsUs: frameSeq * 200000, data: 'AAAAAQ==' },
  });
  assert.equal(reader.accept(unit(1, true)), false);
  assert.equal(reader.read(0, 'h265').error, 'preview_unavailable');
  assert.deepEqual(select.mock.calls[0].arguments, ['hevc', true]);
  assert.equal(reader.accept(unit(1, false)), false);
  assert.equal(reader.accept(unit(1, true)), true);
  assert.deepEqual(reader.read(0, 'hevc').video, unit(1, true).video);
  assert.equal(reader.accept(unit(2, false)), true);
  assert.equal(reader.read(0, 'hevc').error, 'preview_unavailable');
  assert.deepEqual(select.mock.calls[1].arguments, ['hevc', true]);
  assert.equal(reader.read(1, 'hevc').video.keyFrame, false);
  assert.equal(reader.accept({ ...meta, frameSeq: 3, height: 1279, unchanged: true }), true);
  assert.equal(reader.read(2, 'hevc').height, 1278);
  assert.equal(reader.read().error, 'preview_unavailable');
  assert.equal(reader.accept({ ...meta, frameSeq: 4, unchanged: false, image }), true);
  assert.deepEqual(reader.read(0, 'unknown').image, image);
  assert.deepEqual(reader.read(0, 'h264').image, image);
});
