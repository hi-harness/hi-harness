import type { Frame } from './crypto.js';
import type { SecureHost } from './server.js';
import type { StreamHandlers, WireChannel } from './wire-channel.js';

// Ordered JSON fragments keep large encrypted attachments within SCTP message limits.
const maxBytes = 40 * 1024 * 1024;
const chunkSize = 12 * 1024;
type Packet =
  | { type: 'screen'; id: number; sessionId: string; end: number }
  | { type: 'rpc'; id: number; frame: Frame }
  | { type: 'result'; id: number; status: number; frame: Frame }
  | { type: 'stream'; id: number; frame: Frame }
  | { type: 'close'; id: number };

export function peerWire(
  dc: RTCDataChannel,
  fail: () => void,
  host?: { secureHost: SecureHost; deviceId: string },
): WireChannel & {
  readonly open: boolean;
  readonly lost: AbortSignal;
  sendScreen(sessionId: string, end: number, packets: Uint8Array<ArrayBuffer>[]): void;
  close(): void;
} {
  const lifetime = new AbortController();
  dc.binaryType = 'arraybuffer';
  let closed = false;
  let serial = 0;
  let serving = 0;
  const pending = new Map<number, (result?: Extract<Packet, { type: 'result' }>) => void>();
  const receivers = new Map<number, StreamHandlers>();
  const streams = new Map<number, ReturnType<SecureHost['attachSyncStream']>>();
  type Screen = Extract<Packet, { type: 'screen' }>;
  let target: Screen | undefined;
  const queue: {
    text: string;
    rpcId?: number;
    screen?: { route: Screen; packets: Uint8Array<ArrayBuffer>[]; next: number };
  }[] = [];
  let queued = 0;
  let offset = 0;
  let drain: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    drain = undefined;
    try {
      // Native bridges can report bufferedAmount late. Yield after 48-64 KiB
      // to keep native queues bounded.
      for (let n = 0; !closed && queue.length && n < 4; n++) {
        if (dc.readyState !== 'open') return fail();
        if (dc.bufferedAmount > 512 * 1024) break;
        const { text, screen } = queue[0]!;
        if (screen) {
          // Keep a route and its HHF1 batch together. The fragments remain binary
          // and can be replayed unchanged on the original executor socket.
          if (screen.next === 0) dc.send('.' + text);
          const packet = screen.packets[screen.next++];
          if (packet) {
            dc.send(packet.buffer);
            queued -= packet.length;
          } else {
            dc.send('!');
          }
          if (screen.next >= screen.packets.length) {
            queue.shift();
            queued -= text.length;
          }
          continue;
        }
        const part = text.slice(offset, offset + chunkSize);
        offset += part.length;
        const last = offset === text.length;
        dc.send((last ? '.' : '+') + part);
        if (last) {
          queue.shift();
          queued -= text.length;
          offset = 0;
        }
      }
      if (!closed && queue.length)
        drain = setTimeout(flush, dc.bufferedAmount > 512 * 1024 ? 10 : 0);
    } catch {
      fail();
    }
  }
  function send(packet: Packet, packets: Uint8Array<ArrayBuffer>[] = []) {
    if (closed) return;
    const text = JSON.stringify(packet);
    queued += text.length + packets.reduce((sum, packet) => sum + packet.length, 0);
    if (queued > maxBytes || queue.length >= 1024) return fail();
    if (packet.type === 'screen') queue.push({ text, screen: { route: packet, packets, next: 0 } });
    else queue.push(packet.type === 'rpc' ? { text, rpcId: packet.id } : { text });
    if (!drain) flush();
  }
  async function receive(packet: Packet) {
    const { id } = packet;
    if (!Number.isSafeInteger(id) || id < 1) return fail();
    if (!host) {
      if (packet.type === 'result') pending.get(id)?.(packet);
      else if (packet.type === 'stream') receivers.get(id)?.onFrame(packet.frame);
      else if (packet.type === 'close') {
        const receiver = receivers.get(id);
        receivers.delete(id);
        receiver?.onClose();
      } else fail();
      return;
    }
    if (packet.type === 'screen') {
      if (typeof packet.sessionId !== 'string' || !Number.isSafeInteger(packet.end)) return fail();
      target = packet;
    } else if (packet.type === 'rpc') {
      const { frame } = packet;
      if (frame.type !== 'rpc_req' || frame.deviceId !== host.deviceId || serving >= 64)
        return fail();
      serving++;
      try {
        const result = await host.secureHost.handleRpcEnvelope(frame);
        send({ type: 'result', id, status: result.status, frame: result.body as Frame });
      } finally {
        serving--;
      }
    } else if (packet.type === 'close') {
      streams.get(id)?.close();
    } else if (packet.type === 'stream') {
      const { frame } = packet;
      let stream = streams.get(id);
      if (!stream) {
        if (frame.type !== 'client_hello' || frame.deviceId !== host.deviceId || streams.size >= 32)
          return fail();
        stream = host.secureHost.attachSyncStream({
          send: (value) => send({ type: 'stream', id, frame: value }),
          close() {
            streams.delete(id);
            send({ type: 'close', id });
          },
        });
        streams.set(id, stream);
      }
      await stream.onFrame(frame);
    } else fail();
  }
  const parts: string[] = [];
  let size = 0;
  dc.onmessage = ({ data }) => {
    if (closed) return;
    if (data instanceof ArrayBuffer && host && target) {
      host.secureHost.receiveScreen(host.deviceId, target.sessionId, new Uint8Array(data));
      return;
    }
    if (data === '!') {
      if (!parts.length && host && target)
        host.secureHost.receiveScreen(host.deviceId, target.sessionId, target.end);
      target = undefined;
      parts.length = size = 0;
      return;
    }
    if (
      typeof data !== 'string' ||
      data.length < 2 ||
      data.length > chunkSize + 1 ||
      (data[0] !== '.' && data[0] !== '+') ||
      (size += data.length - 1) > maxBytes ||
      parts.length >= Math.ceil(maxBytes / chunkSize)
    )
      return fail();
    target = undefined;
    parts.push(data.slice(1));
    if (data[0] !== '.') return;
    try {
      const packet = JSON.parse(parts.join(''));
      parts.length = size = 0;
      void receive(packet).catch(fail);
    } catch {
      fail();
    }
  };
  return {
    kind: 'hub_peer',
    lost: lifetime.signal,
    sendScreen(sessionId, end, packets) {
      if (!packets.length) {
        const index = queue.findIndex(
          ({ screen }) => screen?.route.sessionId === sessionId && screen.route.end === end,
        );
        if (index >= 0) {
          const item = queue[index]!;
          const screen = item.screen!;
          for (const packet of screen.packets.slice(screen.next)) queued -= packet.length;
          // The header was already sent. Discard the tail and reset this record
          // before the next JSON packet, including when the socket is backpressured.
          queued -= item.text.length;
          queue.splice(index, 1);
          if (screen.next > 0) {
            try {
              dc.send('!');
            } catch {
              fail();
            }
            return;
          }
        }
      }
      send({ type: 'screen', id: ++serial, sessionId, end }, packets);
    },
    get open() {
      return !closed && dc.readyState === 'open';
    },
    exchange(frame: Frame, signal?: AbortSignal) {
      return new Promise<Frame>((resolve, reject) => {
        if (closed || signal?.aborted || pending.size >= 64)
          return reject(new Error('peer_unavailable'));

        const id = ++serial;
        const abort = () => {
          pending.get(id)?.();
          const index = queue.findIndex((item) => item.rpcId === id);
          if (index < 0) return;
          // Ordered delivery puts the reset after all sent fragments and before
          // the next packet, even when the native send buffer is still draining.
          if (index === 0 && offset > 0) {
            offset = 0;
            try {
              dc.send('!');
            } catch {
              return fail();
            }
          }
          queued -= queue[index]!.text.length;
          queue.splice(index, 1);
        };
        const timer = setTimeout(fail, 60_000);
        pending.set(id, (result) => {
          signal?.removeEventListener('abort', abort);
          clearTimeout(timer);
          pending.delete(id);
          if (!result) return reject(new Error(signal?.aborted ? 'Request aborted' : 'peer_lost'));
          if (result.status === 200) return resolve(result.frame);
          const code = (result.frame as { error?: string }).error ?? 'peer_error';
          reject(Object.assign(new Error(code), { status: result.status, code }));
        });
        signal?.addEventListener('abort', abort);
        send({ type: 'rpc', id, frame });
      });
    },
    openStream(handlers) {
      const id = ++serial;
      receivers.set(id, handlers);
      void Promise.resolve().then(() => {
        if (receivers.has(id)) handlers.onOpen();
      });
      return {
        send(frame) {
          if (receivers.has(id)) send({ type: 'stream', id, frame });
        },
        close() {
          if (receivers.delete(id)) send({ type: 'close', id });
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      lifetime.abort();
      clearTimeout(drain);
      queue.length = parts.length = 0;
      for (const finish of pending.values()) finish();
      for (const stream of streams.values()) stream.close();
      for (const receiver of [...receivers.values()]) receiver.onClose();
      receivers.clear();
      dc.onmessage = null;
    },
  };
}
