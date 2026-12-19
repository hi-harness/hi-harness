import type { Frame } from './crypto.js';
import type { RtcDataChannelAdapter } from './webrtc-types.js';

export const MUX_VERSION = 1;
export const MUX_HEADER_BYTES = 14;
export const MUX_CHUNK_SIZE = 16 * 1024;
export const MUX_MAX_CHUNK_PAYLOAD = 64 * 1024;
export const MUX_MAX_MESSAGE_BYTES = 40 * 1024 * 1024;
export const MUX_MAX_CHUNKS_PER_TRANSFER = 4096;
export const MUX_MAX_INFLIGHT_TRANSFERS = 64;
export const MUX_MAX_BUFFERED_BYTES_PER_PEER = 64 * 1024 * 1024;
export const MUX_TRANSFER_TTL_MS = 30_000;
export const MUX_HIGH_WATER_MARK = 256 * 1024;
export const MUX_LOW_WATER_MARK = 64 * 1024;

export type MuxPacket =
  | { kind: 'rpc_req'; reqId: string; envelope: Frame }
  | { kind: 'rpc_res'; reqId: string; status: number; envelope: Frame }
  | { kind: 'stream_open'; streamId: string }
  | { kind: 'stream_frame'; streamId: string; envelope: Frame }
  | { kind: 'stream_close'; streamId: string }
  | { kind: 'ping'; ts: number }
  | { kind: 'pong'; ts: number };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeMuxChunk(
  transferId: number,
  chunkIndex: number,
  totalChunks: number,
  payload: Uint8Array,
): Uint8Array {
  const frame = new Uint8Array(MUX_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint8(0, MUX_VERSION);
  view.setUint8(1, 0);
  view.setUint32(2, transferId >>> 0, false);
  view.setUint32(6, chunkIndex >>> 0, false);
  view.setUint32(10, totalChunks >>> 0, false);
  frame.set(payload, MUX_HEADER_BYTES);
  return frame;
}

export interface DecodedMuxChunk {
  version: number;
  flags: number;
  transferId: number;
  chunkIndex: number;
  totalChunks: number;
  payload: Uint8Array;
}

export function decodeMuxChunk(raw: Uint8Array): DecodedMuxChunk {
  if (!(raw instanceof Uint8Array) || raw.byteLength < MUX_HEADER_BYTES) {
    throw new Error('invalid_mux_chunk');
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint8(0);
  const flags = view.getUint8(1);
  if (version !== MUX_VERSION || flags !== 0) {
    throw new Error('unsupported_mux_version');
  }
  const transferId = view.getUint32(2, false);
  const chunkIndex = view.getUint32(6, false);
  const totalChunks = view.getUint32(10, false);
  if (totalChunks === 0 || totalChunks > MUX_MAX_CHUNKS_PER_TRANSFER || chunkIndex >= totalChunks) {
    throw new Error('invalid_mux_chunk_bounds');
  }
  const payload = raw.subarray(MUX_HEADER_BYTES);
  if (payload.byteLength > MUX_MAX_CHUNK_PAYLOAD) {
    throw new Error('mux_chunk_too_large');
  }
  return { version, flags, transferId, chunkIndex, totalChunks, payload };
}

interface PendingTransfer {
  totalChunks: number;
  chunks: Map<number, Uint8Array>;
  receivedBytes: number;
  createdAt: number;
}

export class MuxReassembler {
  private readonly pending = new Map<number, PendingTransfer>();
  private totalBufferedBytes = 0;
  private readonly now: () => number;
  private readonly maxMessageBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly maxInflight: number;
  private readonly transferTtlMs: number;

  constructor(options?: {
    now?: () => number;
    maxMessageBytes?: number;
    maxBufferedBytes?: number;
    maxInflight?: number;
    transferTtlMs?: number;
  }) {
    this.now = options?.now ?? Date.now;
    this.maxMessageBytes = options?.maxMessageBytes ?? MUX_MAX_MESSAGE_BYTES;
    this.maxBufferedBytes = options?.maxBufferedBytes ?? MUX_MAX_BUFFERED_BYTES_PER_PEER;
    this.maxInflight = options?.maxInflight ?? MUX_MAX_INFLIGHT_TRANSFERS;
    this.transferTtlMs = options?.transferTtlMs ?? MUX_TRANSFER_TTL_MS;
  }

  private pruneExpired(currentTime: number) {
    for (const [id, entry] of this.pending) {
      if (currentTime - entry.createdAt >= this.transferTtlMs) {
        this.totalBufferedBytes -= entry.receivedBytes;
        this.pending.delete(id);
      }
    }
  }

  push(raw: Uint8Array): MuxPacket | null {
    const chunk = decodeMuxChunk(raw);
    if (chunk.totalChunks === 1) {
      if (chunk.payload.byteLength > this.maxMessageBytes) {
        throw new Error('mux_message_too_large');
      }
      return parseMuxPacket(chunk.payload);
    }

    const currentTime = this.now();
    this.pruneExpired(currentTime);

    let entry = this.pending.get(chunk.transferId);
    if (!entry) {
      if (this.pending.size >= this.maxInflight) {
        throw new Error('mux_too_many_inflight');
      }
      entry = {
        totalChunks: chunk.totalChunks,
        chunks: new Map(),
        receivedBytes: 0,
        createdAt: currentTime,
      };
      this.pending.set(chunk.transferId, entry);
    } else if (entry.totalChunks !== chunk.totalChunks) {
      throw new Error('mux_total_chunks_mismatch');
    }

    if (entry.chunks.has(chunk.chunkIndex)) {
      throw new Error('mux_duplicate_chunk');
    }

    // Copy chunk payload so pooled Node Buffers are not retained across chunks.
    const copy = new Uint8Array(chunk.payload.byteLength);
    copy.set(chunk.payload);

    const nextEntryBytes = entry.receivedBytes + copy.byteLength;
    const nextTotalBytes = this.totalBufferedBytes + copy.byteLength;
    if (nextEntryBytes > this.maxMessageBytes) {
      this.totalBufferedBytes -= entry.receivedBytes;
      this.pending.delete(chunk.transferId);
      throw new Error('mux_message_too_large');
    }
    if (nextTotalBytes > this.maxBufferedBytes) {
      throw new Error('mux_buffer_limit_exceeded');
    }

    entry.chunks.set(chunk.chunkIndex, copy);
    entry.receivedBytes = nextEntryBytes;
    this.totalBufferedBytes = nextTotalBytes;

    if (entry.chunks.size < entry.totalChunks) return null;

    this.pending.delete(chunk.transferId);
    this.totalBufferedBytes -= entry.receivedBytes;

    const assembled = new Uint8Array(entry.receivedBytes);
    let offset = 0;
    for (let i = 0; i < entry.totalChunks; i++) {
      const part = entry.chunks.get(i);
      if (!part) throw new Error('mux_missing_chunk');
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    return parseMuxPacket(assembled);
  }

  get bufferedBytes(): number {
    return this.totalBufferedBytes;
  }

  get inflightCount(): number {
    return this.pending.size;
  }

  clear() {
    this.pending.clear();
    this.totalBufferedBytes = 0;
  }
}

function parseMuxPacket(bytes: Uint8Array): MuxPacket {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new Error('invalid_mux_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_mux_packet');
  }
  const pkt = parsed as Record<string, unknown>;
  const kind = pkt['kind'];
  if (
    kind !== 'rpc_req' &&
    kind !== 'rpc_res' &&
    kind !== 'stream_open' &&
    kind !== 'stream_frame' &&
    kind !== 'stream_close' &&
    kind !== 'ping' &&
    kind !== 'pong'
  ) {
    throw new Error('invalid_mux_kind');
  }
  return parsed as MuxPacket;
}

interface OutboundTransfer {
  transferId: number;
  bytes: Uint8Array;
  chunkIndex: number;
  totalChunks: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * 2-tier priority DataChannel mux:
 * - High-priority queue: ping/pong, stream_* control/frames, small RPCs (<= 16 KiB).
 * - Bulk queue: transfers > 16 KiB, drained one 16 KiB chunk at a time so keepalives and
 *   sync heartbeats never suffer head-of-line blocking behind large attachments.
 */
export function createDataChannelMux(
  channel: RtcDataChannelAdapter,
  handlers: {
    onPacket(packet: MuxPacket): void;
    onClose(reason?: Error): void;
    onActivity?(): void;
  },
  options?: {
    chunkSize?: number;
    highWaterMark?: number;
    lowWaterMark?: number;
    maxMessageBytes?: number;
  },
) {
  const chunkSize = options?.chunkSize ?? MUX_CHUNK_SIZE;
  const highWaterMark = options?.highWaterMark ?? MUX_HIGH_WATER_MARK;
  const lowWaterMark = options?.lowWaterMark ?? MUX_LOW_WATER_MARK;
  const maxMessageBytes = options?.maxMessageBytes ?? MUX_MAX_MESSAGE_BYTES;

  const reassembler = new MuxReassembler({ maxMessageBytes });
  const highQueue: OutboundTransfer[] = [];
  const bulkQueue: OutboundTransfer[] = [];
  let nextTransferId = 1;
  let draining = false;
  let closed = false;
  let drainWake: (() => void) | null = null;
  let drainPoll: ReturnType<typeof setTimeout> | null = null;

  try {
    channel.bufferedAmountLowThreshold = lowWaterMark;
  } catch {
    // Some DataChannel implementations ignore threshold updates until open.
  }

  function wakeDrain() {
    if (drainPoll) {
      clearTimeout(drainPoll);
      drainPoll = null;
    }
    const wake = drainWake;
    drainWake = null;
    wake?.();
  }

  function closeWith(reason?: Error) {
    if (closed) return;
    closed = true;
    wakeDrain();
    reassembler.clear();
    const err = reason ?? new Error('p2p_channel_closed');
    while (highQueue.length) highQueue.shift()!.reject(err);
    while (bulkQueue.length) bulkQueue.shift()!.reject(err);
    try {
      channel.close();
    } catch {}
    handlers.onClose(reason);
  }

  channel.onBufferedAmountLow(() => {
    wakeDrain();
  });

  channel.onMessage((raw) => {
    if (closed) return;
    try {
      handlers.onActivity?.();
      const packet = reassembler.push(raw);
      if (packet) handlers.onPacket(packet);
    } catch (err) {
      closeWith(err instanceof Error ? err : new Error('mux_decode_failed'));
    }
  });

  channel.onClose(() => closeWith());
  channel.onError((err) => closeWith(err));

  function waitForDrain(): Promise<void> {
    if (closed) return Promise.reject(new Error('p2p_channel_closed'));
    if (channel.readyState !== 'open') return Promise.reject(new Error('p2p_channel_not_open'));
    if (channel.bufferedAmount <= highWaterMark) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(new Error('p2p_channel_closed'));
        return;
      }
      drainWake = () => {
        if (closed) reject(new Error('p2p_channel_closed'));
        else resolve();
      };
      // Bounded fallback poll in case a native/werift DataChannel does not emit bufferedamountlow.
      drainPoll = setTimeout(() => {
        drainPoll = null;
        wakeDrain();
      }, 25);
    });
  }

  async function drain() {
    if (draining || closed) return;
    draining = true;
    try {
      while (!closed && (highQueue.length > 0 || bulkQueue.length > 0)) {
        if (channel.readyState !== 'open') {
          closeWith(new Error('p2p_channel_not_open'));
          return;
        }
        while (!closed && channel.bufferedAmount > highWaterMark) {
          await waitForDrain();
        }
        if (closed) return;

        // Always prioritize small control/sync/RPC frames ahead of every single bulk chunk.
        const transfer = highQueue.length > 0 ? highQueue[0]! : bulkQueue[0]!;
        const isHigh = highQueue.length > 0;
        const start = transfer.chunkIndex * chunkSize;
        const end = Math.min(start + chunkSize, transfer.bytes.byteLength);
        const frame = encodeMuxChunk(
          transfer.transferId,
          transfer.chunkIndex,
          transfer.totalChunks,
          transfer.bytes.subarray(start, end),
        );
        try {
          channel.send(frame);
        } catch (err) {
          closeWith(err instanceof Error ? err : new Error('p2p_send_failed'));
          return;
        }
        transfer.chunkIndex++;
        if (transfer.chunkIndex >= transfer.totalChunks) {
          if (isHigh) highQueue.shift();
          else bulkQueue.shift();
          transfer.resolve();
        } else if (!isHigh && bulkQueue.length > 1) {
          // Round-robin across concurrent bulk transfers for fairness.
          bulkQueue.push(bulkQueue.shift()!);
        }
      }
    } catch {
      // Errors during waitForDrain already closed the mux.
    } finally {
      draining = false;
    }
  }

  function sendPacket(packet: MuxPacket): Promise<void> {
    if (closed || channel.readyState !== 'open') {
      return Promise.reject(new Error('p2p_channel_closed'));
    }
    const bytes = textEncoder.encode(JSON.stringify(packet));
    if (bytes.byteLength > maxMessageBytes) {
      return Promise.reject(new Error('mux_message_too_large'));
    }
    const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / chunkSize));
    if (totalChunks > MUX_MAX_CHUNKS_PER_TRANSFER) {
      return Promise.reject(new Error('mux_message_too_large'));
    }
    const transferId = nextTransferId >>> 0;
    nextTransferId = (nextTransferId + 1) >>> 0 || 1;
    const isHighPriority =
      packet.kind === 'ping' ||
      packet.kind === 'pong' ||
      packet.kind === 'stream_open' ||
      packet.kind === 'stream_close' ||
      packet.kind === 'stream_frame' ||
      bytes.byteLength <= chunkSize;

    return new Promise<void>((resolve, reject) => {
      const transfer: OutboundTransfer = {
        transferId,
        bytes,
        chunkIndex: 0,
        totalChunks,
        resolve,
        reject,
      };
      if (isHighPriority) highQueue.push(transfer);
      else bulkQueue.push(transfer);
      void drain();
    });
  }

  return {
    sendPacket,
    get closed() {
      return closed;
    },
    close() {
      closeWith();
    },
  };
}
