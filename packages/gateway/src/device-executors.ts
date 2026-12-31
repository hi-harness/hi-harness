import { randomUUID } from 'node:crypto';
import {
  ApplicationError,
  canStartDeviceRpc,
  dataScopeKey,
  deviceRpcLane,
  deviceRpcMaxInFlight,
  deviceRpcTimeoutMs,
  unpackScreenRecord,
  type AccountScope,
  type DeviceGrantView,
  type DeviceRpcLane,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import type { PluginDeviceClient } from '@hi-harness/plugin-sdk';
import { WebSocket } from 'ws';
import type { GatewayDependencies, GatewayOptions } from './api.js';
import { sessionHash } from './http.js';
import { ScreenPreviewReceiver } from './screen-preview.js';

// The v1 receiver has two urgent slots. Only preemptible polls can borrow them.
const interruptSlots = 2;
const interruptTypes = new Set(['estop', 'takeover', 'pause', 'stop', 'release']);

type Payload = Record<string, JsonValue>;
interface PendingCall {
  lane: DeviceRpcLane;
  interrupts: boolean;
  sent: boolean;
  verifying?: boolean;
  finish(result?: Payload): void;
}
type Registration = {
  adapter: string;
  token: string;
  agentId: string;
  name: string;
  platform: string;
};
interface Endpoint {
  context: RequestContext;
  adapter: string;
  session: string;
  grantId?: string;
  owner?: { lifetime: AbortSignal; runId?: string };
  preview?: boolean;
  releasing?: Promise<void>;
  info: { id: string; platform: string; name: string };
  authorized(): Promise<boolean>;
  call(action: Payload, signal?: AbortSignal): Promise<Payload>;
  close(): void;
}

function unavailable(): never {
  throw new ApplicationError('unavailable', 'Device disconnected or outcome unknown');
}

function matches(context: RequestContext, adapter: string, endpoint: Endpoint) {
  return (
    endpoint.adapter === adapter &&
    context.principalId === context.scope.accountId &&
    context.delegationRef === undefined &&
    dataScopeKey(context.scope) === dataScopeKey(endpoint.context.scope)
  );
}

// Shared by both listeners of one Runtime. Never route by a device name or a caller-supplied grant.
export function createDeviceExecutors(
  listPaired?: (context: RequestContext) => Promise<readonly DeviceGrantView[]>,
) {
  const active = new Map<string, Endpoint>();
  return {
    register(endpoint: Endpoint) {
      for (const old of active.values()) {
        if (matches(endpoint.context, endpoint.adapter, old) && old.grantId === endpoint.grantId) {
          active.delete(old.info.id);
          old.close();
        }
      }
      active.set(endpoint.info.id, endpoint);
      return () => {
        if (active.get(endpoint.info.id) === endpoint) active.delete(endpoint.info.id);
      };
    },
    logout(session: string) {
      for (const endpoint of active.values()) {
        if (endpoint.session === session) endpoint.close();
      }
    },
    revoke(owner: AccountScope, deviceId: string) {
      for (const device of active.values()) {
        const scope = device.context.scope;
        if (
          device.grantId === deviceId &&
          scope.tenantId === owner.tenantId &&
          scope.accountId === owner.accountId
        ) {
          active.delete(device.info.id);
          device.close();
        }
      }
    },
    client(context: RequestContext, adapter: string, lifetime: AbortSignal): PluginDeviceClient {
      lifetime.addEventListener(
        'abort',
        () => {
          for (const device of active.values()) {
            if (device.owner?.lifetime !== lifetime) continue;
            const { runId } = device.owner;
            delete device.owner;
            // Allow cancellations to propagate before releasing, and fence the next activation.
            device.releasing = Promise.resolve()
              .then(() => device.call({ type: 'release', ...(runId !== undefined && { runId }) }))
              .then((result) => {
                if (!result.ok) device.close();
              }, device.close)
              .finally(() => {
                delete device.releasing;
              });
          }
        },
        { once: true },
      );
      return {
        async list(options) {
          lifetime.throwIfAborted();
          if (
            context.principalId !== context.scope.accountId ||
            context.delegationRef !== undefined
          )
            return [];
          const devices = [...active.values()].filter((d) => matches(context, adapter, d));
          const [valid, paired] = await Promise.all([
            Promise.all(devices.map((device) => device.authorized())),
            options?.includePaired && listPaired ? listPaired(context) : [],
          ]);
          lifetime.throwIfAborted();
          const connected = devices.filter((d, i) => valid[i] && active.has(d.info.id));
          const registered = new Set(connected.map((d) => d.grantId));
          return [
            ...connected.map((d) => ({ ...d.info })),
            ...paired
              .filter(
                (d) =>
                  d.grantSource === 'pairing' &&
                  (d.platform === 'android' || d.platform === 'ios') &&
                  !registered.has(d.deviceId),
              )
              .map((d) => ({
                id: randomUUID(),
                name: d.alias || d.deviceModel || d.deviceName,
                platform: d.platform,
                connected: false as const,
                ...(d.online !== undefined && { online: d.online }),
              })),
          ];
        },
        async invoke(id, action, signal) {
          const device = active.get(id);
          if (!device || !matches(context, adapter, device)) return unavailable();
          if (device.releasing) await device.releasing;
          lifetime.throwIfAborted();
          if (active.get(id) !== device) return unavailable();
          const owner = device.owner ?? { lifetime };
          if (owner.lifetime !== lifetime) throw new ApplicationError('conflict', 'Device is busy');
          const abort = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
          if (action.type === 'status' || (action.type === 'preview' && device.preview))
            return device.call(action, abort);
          device.owner = owner;
          const runId = typeof action.runId === 'string' ? action.runId : undefined;
          // The device can bind the first run before its reply reaches the gateway.
          const claiming = action.type !== 'release' && !owner.runId && runId;
          if (claiming) owner.runId = claiming;
          let result;
          try {
            result = await device.call(action, abort);
          } catch (error) {
            // A lost reply can leave the device holding the run until teardown.
            if (claiming && !(error instanceof ApplicationError && error.code === 'unavailable'))
              delete owner.runId;
            throw error;
          }
          if (!result.ok || device.owner !== owner) return result;
          if (action.type === 'release') {
            if (!owner.runId || owner.runId === runId) delete device.owner;
          } else if (runId) owner.runId = runId;
          return result;
        },
      };
    },
  };
}

function registration(frame: Payload): frame is Payload & Registration {
  return (
    frame.type === 'auth' &&
    frame.version === 1 &&
    typeof frame.token === 'string' &&
    !!frame.token &&
    frame.token.length <= 8192 &&
    typeof frame.agentId === 'string' &&
    /^[A-Za-z0-9_.:-]{1,160}$/.test(frame.agentId) &&
    typeof frame.adapter === 'string' &&
    /^[a-z][a-z0-9-]{0,63}$/.test(frame.adapter) &&
    typeof frame.platform === 'string' &&
    ['macos', 'android', 'ios'].includes(frame.platform) &&
    typeof frame.name === 'string' &&
    frame.name.trim().length > 0 &&
    frame.name.length <= 128 &&
    !/\p{Cc}/u.test(frame.name)
  );
}

export function deviceListener(deps: GatewayDependencies, options: GatewayOptions) {
  const clients = new Set<WebSocket>();
  const direct = options.surface === 'direct_access';
  async function identity(frame: Registration) {
    if (!deps.authenticateExecutor) return unavailable();
    const { token, agentId, platform } = frame;
    const { context, device } = await deps.authenticateExecutor(token, agentId);
    if (direct) {
      if (
        device?.grantSource !== 'pairing' ||
        device.platform !== (platform === 'macos' ? 'desktop' : platform)
      )
        return unavailable();
    } else if (device || platform !== 'macos') return unavailable();
    if (context.scope.agentId !== agentId) return unavailable();
    if (context.delegationRef !== undefined || context.principalId !== context.scope.accountId)
      return unavailable();
    return { context, device };
  }
  return {
    connect(ws: WebSocket) {
      if (clients.size >= (options.maxSyncConnections ?? 100)) return ws.terminate();
      clients.add(ws);
      let unregister: (() => void) | undefined;
      // IDs are scoped to this authenticated socket. A new socket can start at 1 again.
      const pending = new Map<string, PendingCall>();
      let multiplex = false;
      let binaryScreen = false;
      let endedThrough = 0;
      let sequence = 0;
      let legacyCancelled: string | undefined;
      let checkingStatus: Promise<Payload> | undefined;
      let inputTail = Promise.resolve();
      let preview: ScreenPreviewReceiver | undefined;
      let previewEpoch = 0;
      let alive = true;
      const disconnect = () => {
        unregister?.();
        for (const call of pending.values()) call.finish();
      };
      const close = () => {
        disconnect();
        ws.terminate();
      };
      const reject = () => {
        disconnect();
        ws.close(1008);
      };
      // Slow handshakes may retry. Reserve 1008 for rejected credentials.
      const deadline = setTimeout(close, 5000);
      const heartbeat = setInterval(() => {
        if (!alive) return close();
        alive = false;
        ws.ping();
      }, options.heartbeatMs ?? 30000);
      ws.on('pong', () => {
        alive = true;
      });
      ws.once('error', close);
      ws.once('close', () => {
        previewEpoch++;
        preview?.clear();
        clients.delete(ws);
        clearTimeout(deadline);
        clearInterval(heartbeat);
        disconnect();
      });
      const send = (data: string) =>
        ws.send(data, (error) => {
          if (error) close();
        });
      let registering = false;
      let authorized: () => Promise<boolean>;
      async function receive(frame: Payload) {
        if (unregister) {
          if (preview && frame.version === 1) {
            if (frame.type === 'previewEnd') {
              previewEpoch++;
              // An earlier image can still be in flight on the independent screen lane.
              if (
                binaryScreen &&
                typeof frame.through === 'number' &&
                Number.isSafeInteger(frame.through)
              )
                endedThrough = Math.max(endedThrough, frame.through);
              preview.clear();
              return;
            }
            if (frame.type === 'preview') {
              const epoch = previewEpoch;
              const update = frame.update;
              if (
                !update ||
                typeof update !== 'object' ||
                !('frameSeq' in update) ||
                !Number.isSafeInteger(update.frameSeq)
              )
                return close();
              if (!(await authorized()) || epoch !== previewEpoch) return;
              const accepted =
                typeof update.frameSeq === 'number' &&
                update.frameSeq > endedThrough &&
                preview.accept(update);
              send(
                JSON.stringify({
                  version: 1,
                  type: 'previewAck',
                  frameSeq: update.frameSeq,
                  accepted,
                }),
              );
              return;
            }
          }
          const key = multiplex ? frame.requestId : frame.id;
          if (frame.version !== 1 || typeof key !== 'string') return close();
          const current = pending.get(key);
          // Cancellations can cross any number of replies. Never reuse a sequence number.
          if (!current && multiplex && /^[1-9]\d*$/.test(key) && Number(key) <= sequence) return;
          if (!multiplex && key === legacyCancelled) {
            legacyCancelled = undefined;
            return;
          }
          if (
            !current?.sent ||
            current.verifying ||
            !frame.result ||
            typeof frame.result !== 'object' ||
            Array.isArray(frame.result) ||
            !('ok' in frame.result) ||
            typeof frame.result.ok !== 'boolean'
          )
            return close();
          current.verifying = true;
          if (await authorized()) current.finish(frame.result as Payload);
          return;
        }
        if (registering || !registration(frame)) return reject();
        registering = true;
        const { context, device } = await identity(frame);
        if (ws.readyState !== WebSocket.OPEN) return;
        multiplex = frame.multiplex === true;
        binaryScreen =
          !!device &&
          frame.adapter === 'hi-cua' &&
          frame.platform === 'ios' &&
          frame.binaryScreen === 1;
        authorized = async () => {
          try {
            const next = await identity(frame);
            if (
              ws.readyState === WebSocket.OPEN &&
              next.device?.deviceId === device?.deviceId &&
              dataScopeKey(next.context.scope) === dataScopeKey(context.scope)
            )
              return true;
          } catch {
            // Credentials may have expired or been revoked since the handshake.
          }
          reject();
          return false;
        };
        if (
          device &&
          frame.adapter === 'hi-cua' &&
          frame.platform === 'ios' &&
          frame.preview === true
        )
          preview = new ScreenPreviewReceiver(
            binaryScreen && frame.videoPreview === 1
              ? (codec, forceKeyFrame) =>
                  send(JSON.stringify({ version: 1, type: 'previewCodec', codec, forceKeyFrame }))
              : undefined,
          );
        unregister = deps.deviceExecutors!.register({
          context,
          preview: !!preview,
          session: sessionHash(frame.token),
          adapter: frame.adapter,
          ...(device && { grantId: device.deviceId }),
          info: {
            id: randomUUID(),
            name: device?.alias || device?.deviceName || frame.name,
            platform: frame.platform,
          },
          authorized,
          close: reject,
          async call(action, signal) {
            const id = multiplex ? String(++sequence) : randomUUID();
            const message = JSON.stringify({
              version: 1,
              ...(multiplex ? { requestId: id } : { id }),
              action,
            });
            if (Buffer.byteLength(message) > 16384)
              throw new ApplicationError('invalid_request', 'Device command too large');
            const cached = action.type === 'preview' ? preview : undefined;
            // A cache read never consumes a capture slot or waits behind a screenshot.
            if (cached) {
              if (!(await authorized())) return unavailable();
              signal?.throwIfAborted();
              return cached.read(action.afterSeq, action.codec);
            }
            // Only legacy discovery occupies the single slot needed by the next input or release.
            if (checkingStatus) await Promise.allSettled([checkingStatus]);
            signal?.throwIfAborted();
            if (ws.readyState !== WebSocket.OPEN) return unavailable();
            const interrupt =
              multiplex && typeof action.type === 'string' && interruptTypes.has(action.type);
            const lane = !multiplex ? 'legacy' : interrupt ? 'urgent' : deviceRpcLane(action.type);
            const orderedInput = frame.platform === 'ios' && lane === 'control';
            let ordinary = 0;
            let controlPending = false;
            for (const call of pending.values()) {
              if (call.interrupts && lane === 'control') return { ok: false, error: 'cancelled' };
              // A slow authorization must not dispatch input after a stop.
              if (interrupt && call.lane === 'control' && !call.sent)
                call.finish({ ok: false, error: 'cancelled' });
              // Serialized iOS inputs share one wire slot. An interrupt drops the queued tail.
              if (call.lane === 'control') controlPending = true;
              else if (call.lane !== 'urgent') ordinary++;
            }
            if (interrupt && !canStartDeviceRpc(pending, lane)) {
              // Both ends enforce the wire quota. Cancel one poll on the ordered socket
              // before dispatching the interrupt, without waiting for a poll reply.
              for (const [key, poll] of pending) {
                if (poll.lane !== 'urgent' || poll.interrupts) continue;
                if (poll.sent) send(JSON.stringify({ version: 1, cancel: key }));
                poll.finish({ ok: false, error: 'cancelled' });
                break;
              }
            }
            const needsSlot = lane !== 'urgent' && !(orderedInput && controlPending);
            const ordinaryFull =
              ordinary + Number(controlPending) >= deviceRpcMaxInFlight - interruptSlots;
            if (
              (multiplex && needsSlot && ordinaryFull) ||
              (orderedInput
                ? pending.size >= deviceRpcMaxInFlight
                : !canStartDeviceRpc(pending, lane))
            ) {
              if (!multiplex) throw new ApplicationError('conflict', 'Device is busy');
              throw new ApplicationError('unavailable', 'device_busy');
            }
            // Reserve before asynchronous authorization so competing calls cannot race admission.
            const result = new Promise<Payload>((resolve, reject) => {
              const cancel = () => {
                if (call.sent && ws.readyState === WebSocket.OPEN) {
                  if (!multiplex) legacyCancelled = id;
                  send(JSON.stringify({ version: 1, cancel: id }));
                }
                call.finish();
              };
              const timer = setTimeout(multiplex ? close : cancel, deviceRpcTimeoutMs);
              signal?.addEventListener('abort', cancel, { once: true });
              const call: PendingCall = {
                lane,
                interrupts: interrupt,
                sent: false,
                finish(result) {
                  if (pending.get(id) !== call) return;
                  pending.delete(id);
                  clearTimeout(timer);
                  signal?.removeEventListener('abort', cancel);
                  if (lane === 'legacy') checkingStatus = undefined;
                  if (result) resolve(result);
                  // Legacy callers can abort during authorization before a command is sent.
                  else if (lane === 'legacy' && !call.sent && signal?.aborted)
                    reject(signal.reason);
                  else reject(new ApplicationError('unavailable', 'Device action outcome unknown'));
                },
              };
              pending.set(id, call);
              const dispatch = async () => {
                if (pending.get(id) !== call || !(await authorized()) || pending.get(id) !== call)
                  return;
                call.sent = true;
                send(message);
                // The interrupt itself preempts native input. Retire the matching RPC
                // even if its reply is already awaiting reauthorization.
                if (interrupt) {
                  for (const active of pending.values()) {
                    if (active.lane === 'control') active.finish({ ok: false, error: 'cancelled' });
                  }
                }
              };
              void (orderedInput ? inputTail.then(dispatch) : dispatch()).catch(close);
            });
            // A cancelled middle request may settle before its predecessor.
            if (orderedInput) inputTail = Promise.allSettled([inputTail, result]).then(() => {});
            if (!multiplex && action.type === 'status') checkingStatus = result;
            return result;
          },
        });
        clearTimeout(deadline);
        send(
          JSON.stringify({
            version: 1,
            type: 'ready',
            ...(binaryScreen && { binaryScreen: 1 }),
            ...(preview && { preview: true, previewClock: preview.previewClock }),
          }),
        );
      }
      ws.on('message', (raw, binary) => {
        if (!unregister && (binary || raw.toString().length > 16384)) return close();
        void Promise.resolve()
          .then(() => {
            if (!binary) return receive(JSON.parse(raw.toString()));
            if (!binaryScreen || !Buffer.isBuffer(raw)) return close();
            const { metadata, payload } = unpackScreenRecord(raw);
            if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
              return close();
            const frame = metadata as Payload;
            const body = frame.type === 'preview' ? frame.update : frame.result;
            if (
              !body ||
              typeof body !== 'object' ||
              Array.isArray(body) ||
              'image' in body ||
              (frame.type !== undefined && frame.type !== 'preview')
            )
              return close();
            // The existing plugin API and preview schema consume Base64 only at this boundary.
            const data = Buffer.from(payload.buffer, payload.byteOffset, payload.length).toString(
              'base64',
            );
            if ('video' in body) {
              if (frame.type !== 'preview' || !body.video || typeof body.video !== 'object')
                return close();
              (body as Payload).video = { ...body.video, data };
            } else (body as Payload).image = { mimeType: 'image/jpeg', data };
            return receive(frame);
          })
          .catch(reject);
      });
    },
    async close() {
      await Promise.all(
        [...clients].map(
          (ws) =>
            new Promise<void>((resolve) => {
              ws.once('close', () => resolve());
              ws.terminate();
            }),
        ),
      );
    },
  };
}
