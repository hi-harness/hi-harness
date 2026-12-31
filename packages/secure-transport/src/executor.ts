import {
  canStartDeviceRpc,
  deviceRpcLane,
  deviceRpcTimeoutMs,
  packScreenRecord,
  type DeviceRpcLane,
  type ScreenPreview,
  type ScreenVideoPreview,
  type ScreenVideoCodec,
} from '@hi-harness/contracts';

import { fromBase64Url, toBase64Url } from './crypto.js';

type Message = Record<string, unknown>;
type PendingCall = {
  lane: DeviceRpcLane;
  controller: AbortController;
  timeout: ReturnType<typeof setTimeout>;
};

type VideoUpdate = Omit<ScreenVideoPreview, 'video'> & {
  video: Omit<ScreenVideoPreview['video'], 'data'> & { data: Uint8Array };
};

export interface PreviewChannel {
  readonly video?: { codec: ScreenVideoCodec; forceKeyFrame: boolean } | undefined;
  send(
    frame:
      | VideoUpdate
      | Extract<ScreenPreview, { unchanged: true }>
      | (Omit<Extract<ScreenPreview, { unchanged: false }>, 'image'> & {
          image: { mimeType: 'image/jpeg'; data: string | Uint8Array };
        }),
  ): Promise<boolean>;
  end(): void;
}

export interface ExecutorOptions {
  adapter: string;
  platform: string;
  name: string;
  /** Advertise support for concurrent requestId frames. Older gateways still send id. */
  multiplex?: boolean;
  binaryScreen?: boolean;
  videoPreview?: boolean;
  onRequest(action: Message, signal: AbortSignal): Promise<Message>;
  onReady?(): void;
  onPreviewReady?(channel: PreviewChannel): void;
  onClose(): void;
}

export function createExecutorReceiver(
  options: Pick<ExecutorOptions, 'onRequest' | 'onReady' | 'onClose' | 'onPreviewReady'>,
  send: (frame: Message) => void,
  sendBinary?: (record: Uint8Array<ArrayBuffer>, key?: string) => void,
  cancelBinary?: (key?: string) => void,
) {
  let binary = false;
  let lastPreview = 0;
  let video: PreviewChannel['video'];
  function sendResult(frame: Message, field: 'result' | 'update') {
    const body = frame[field] as Message;
    if (field === 'update' && body.video && binary && sendBinary) {
      const { video: unit, ...metadata } = body as VideoUpdate;
      const { data, ...description } = unit;
      return sendBinary(
        packScreenRecord({ ...frame, update: { ...metadata, video: description } }, data),
      );
    }
    const image = body.image as Message | undefined;
    if (image?.mimeType !== 'image/jpeg') return send(frame);
    const { data } = image;
    if (binary && sendBinary && (typeof data === 'string' || data instanceof Uint8Array)) {
      const jpeg =
        typeof data === 'string'
          ? fromBase64Url(data.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''))
          : data;
      const { image: _image, ...metadata } = body;
      return sendBinary(
        packScreenRecord({ ...frame, [field]: metadata }, jpeg),
        field === 'update' ? undefined : String(frame.requestId ?? frame.id),
      );
    }
    if (data instanceof Uint8Array) {
      const encoded = toBase64Url(data).replace(/-/g, '+').replace(/_/g, '/');
      const base64 = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
      return send({ ...frame, [field]: { ...body, image: { ...image, data: base64 } } });
    }
    send(frame);
  }
  const pending = new Map<string, PendingCall>();
  let ready = false;
  let closed = false;
  let preview:
    | { seq: number; resolve(accepted: boolean): void; timeout: ReturnType<typeof setTimeout> }
    | undefined;
  function finishPreview(accepted: boolean) {
    if (!preview) return;
    if (!accepted) cancelBinary?.();
    clearTimeout(preview.timeout);
    preview.resolve(accepted);
    preview = undefined;
  }
  function cancelCall(key: string) {
    const call = pending.get(key);
    if (!call) return;
    pending.delete(key);
    clearTimeout(call.timeout);
    call.controller.abort();
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const key of pending.keys()) cancelCall(key);
    finishPreview(false);
    options.onClose();
  }
  async function dispatch(key: string, action: Message, call: PendingCall) {
    let result: Message;
    try {
      result = await options.onRequest(action, call.controller.signal);
    } catch {
      result = { ok: false, error: 'device_action_failed' };
    }
    if (pending.get(key) !== call) return;
    pending.delete(key);
    clearTimeout(call.timeout);
    sendResult(
      { version: 1, ...(call.lane === 'legacy' ? { id: key } : { requestId: key }), result },
      'result',
    );
  }
  return {
    close,
    message(frame: unknown) {
      if (closed) return;
      if (!frame || typeof frame !== 'object') return close();
      const { version, id, requestId, type, action, cancel } = frame as Message;
      if (version !== 1) return close();
      if (!ready) {
        if (type !== 'ready') return close();
        ready = true;
        binary = !!sendBinary && (frame as Message).binaryScreen === 1;
        if ((frame as Message).preview === true) {
          // Express capture time in the receiver's clock. Handshake transit time
          // shortens freshness conservatively. Never restart the TTL on arrival.
          const clock = (frame as Message).previewClock;
          const offset =
            typeof clock === 'number' && Number.isSafeInteger(clock) ? clock - Date.now() : 0;
          options.onPreviewReady?.({
            get video() {
              return video;
            },
            send(update) {
              if ('video' in update && !binary) return Promise.resolve(false);
              if (closed || preview) return Promise.resolve(false);
              return new Promise<boolean>((resolve) => {
                const timeout = setTimeout(() => finishPreview(false), update.ttlMs);
                preview = { seq: update.frameSeq, resolve, timeout };
                lastPreview = update.frameSeq;
                sendResult(
                  {
                    version,
                    type: 'preview',
                    update: offset ? { ...update, capturedAt: update.capturedAt + offset } : update,
                  },
                  'update',
                );
              });
            },
            end() {
              finishPreview(false);
              if (!closed)
                send({ version, type: 'previewEnd', ...(binary && { through: lastPreview }) });
            },
          });
        }
        return options.onReady?.();
      }
      if (type === 'previewCodec' && binary && options.onPreviewReady) {
        const { codec, forceKeyFrame } = frame as Message;
        video =
          codec === 'h264' || codec === 'hevc'
            ? { codec, forceKeyFrame: forceKeyFrame === true || video?.codec !== codec }
            : undefined;
        return;
      }
      if (type === 'previewAck' && options.onPreviewReady) {
        const { frameSeq, accepted } = frame as Message;
        if (preview && preview.seq === frameSeq) finishPreview(accepted === true);
        return;
      }
      if (typeof cancel === 'string') {
        cancelBinary?.(cancel);
        return cancelCall(cancel);
      }
      const legacy = requestId === undefined;
      const key = legacy ? id : requestId;
      if (
        typeof key !== 'string' ||
        (!legacy && (!key || id !== undefined)) ||
        !action ||
        typeof action !== 'object' ||
        Array.isArray(action)
      )
        return close();
      // Never replace an outstanding call or send two replies for the same key.
      if (pending.has(key)) return;
      const lane = legacy ? 'legacy' : deviceRpcLane((action as Message).type);
      if (!canStartDeviceRpc(pending, lane)) {
        return send({
          version,
          ...(legacy ? { id } : { requestId }),
          result: { ok: false, error: 'device_busy', status: 503 },
        });
      }
      const call = {
        lane,
        controller: new AbortController(),
        timeout: setTimeout(close, deviceRpcTimeoutMs),
      };
      pending.set(key, call);
      void dispatch(key, action as Message, call).catch(close);
    },
  };
}
