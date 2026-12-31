import { maxScreenRecordBytes } from '@hi-harness/contracts';
import { openScreenChunk, screenChunkBytes, sealScreenChunk, type Session } from './crypto.js';
import type { PeerSession } from './peer-session.js';

// Enough credit for throughput, without placing a multi-megabyte JPEG ahead of control.
// The receiver acknowledges each batch and the last fragment of each record over E2EE.
const batchSize = 8;
type Packet = Uint8Array<ArrayBuffer>;

export function createScreenSender(
  session: Session,
  relay: (frame: Packet) => void | Promise<void>,
  fail: (error: unknown) => void,
  route?: { path: PeerSession | undefined; cancel(end: number): void },
) {
  type Item = { record: Packet; key: string | undefined; cancelled?: boolean };
  const queue: Item[] = [];
  let current: Item | undefined;
  let offset = 0;
  let closed = false;
  let pending: { end: number; finish(): void } | undefined;

  // A screen credit owns exactly one batch. Peer loss releases it to the Hub
  // immediately. A silent drop uses the same fallback after one second.
  async function transmit(end: number, packets: Packet[], item: Item) {
    const peer = route?.path?.channel;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let replayed = false;
    let resolve!: () => void;
    const delivered = new Promise<void>((done) => {
      resolve = done;
    });
    const batch = {
      end,
      finish() {
        clearTimeout(timer);
        peer?.lost.removeEventListener('abort', fallback);
        if (pending === batch) pending = undefined;
        resolve();
      },
    };
    function fallback() {
      if (replayed || pending !== batch || closed) return;
      replayed = true;
      // Never re-encrypt or repeat a device command on a route change.
      if (!packets.length) return route!.cancel(end);
      void (async () => {
        for (const packet of packets) {
          if (pending !== batch || closed || item.cancelled) break;
          await relay(packet);
        }
      })().catch(fail);
    }
    pending = batch;
    if (peer) {
      peer.lost.addEventListener('abort', fallback, { once: true });
      timer = setTimeout(() => {
        if (pending === batch && !replayed) route?.path?.fallback();
      }, 1000);
      peer.sendScreen(session.sessionId, offset, packets);
    } else fallback();
    await delivered;
  }

  async function drain() {
    while (!closed && queue.length) {
      const item = queue.shift()!;
      current = item;
      const start = offset;
      // Reserve the whole record, even if cancelled during encryption. A future
      // chunk must never reuse a nonce from an abandoned screen.
      offset += item.record.length;
      for (let at = 0; at < item.record.length && !closed && !item.cancelled; ) {
        const packets: Packet[] = [];
        while (
          at < item.record.length &&
          packets.length < batchSize &&
          !closed &&
          !item.cancelled
        ) {
          const bytes = item.record.slice(at, at + screenChunkBytes);
          packets.push(await sealScreenChunk(session, start + at, bytes));
          at += bytes.length;
        }
        if (!closed && !item.cancelled) await transmit(start + at, packets, item);
      }
      if (item.cancelled && !closed) await transmit(offset, [], item);
      current = undefined;
    }
  }

  return {
    send(record: Packet, key?: string) {
      if (closed) return;
      queue.push({ record, key });
      if (!current) void drain().catch(fail);
    },
    cancel(key?: string) {
      const index = queue.findIndex((item) => item.key === key);
      if (index >= 0) queue.splice(index, 1);
      if (!route || !current || current.key !== key || current.cancelled) return;
      current.cancelled = true;
      pending?.finish();
    },
    acknowledge(end: unknown) {
      if (pending?.end === end) pending?.finish();
    },
    close() {
      closed = true;
      queue.length = 0;
      pending?.finish();
    },
  };
}

export function createScreenReceiver(
  session: Session,
  deliver: (record: Packet) => Promise<void>,
  acknowledge: (end: number) => void,
) {
  let offset = 0;
  let record: Packet | undefined;
  let used = 0;
  let count = 0;
  return async (frame: Uint8Array | number) => {
    if (typeof frame === 'number') {
      // Ordered peer '!' and encrypted relay cancellation can race on a drop.
      if (!Number.isSafeInteger(frame) || frame > offset + maxScreenRecordBytes)
        throw new Error('invalid_screen_cancel');
      if (frame < offset) return;
      record = undefined;
      used = count = 0;
      offset = frame;
      acknowledge(offset);
      return;
    }
    const chunk = await openScreenChunk(session, frame);
    if (chunk.offset < offset) return;
    if (chunk.offset !== offset) throw new Error('screen_offset_gap');
    if (!record) {
      const size = new DataView(chunk.bytes.buffer).getUint32(0);
      if (size <= 8 || size > maxScreenRecordBytes) throw new Error('invalid_screen_size');
      record = new Uint8Array(size);
    }
    if (chunk.bytes.length !== Math.min(screenChunkBytes, record.length - used))
      throw new Error('invalid_screen_length');
    record.set(chunk.bytes, used);
    used += chunk.bytes.length;
    offset += chunk.bytes.length;
    count++;
    if (used === record.length) {
      await deliver(record);
      record = undefined;
      used = 0;
    }
    if (!record || count === batchSize) {
      count = 0;
      acknowledge(offset);
    }
  };
}
