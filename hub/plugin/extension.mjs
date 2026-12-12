import { hostname } from 'node:os';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import QRCode from 'qrcode';
import WebSocket from 'ws';
import { connectHostToHub, relayOrigin, formatHubPairingUri } from './vendor/transport.js';
import { resolveRuntimeOptions } from './configuration.mjs';

function ok(data) {
  return { status: 200, body: { ok: true, ...data } };
}

function fail(code, message) {
  return { status: 200, body: { ok: false, code, message } };
}

function normalizeRelayUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  return relayOrigin(raw, { allowInsecureLoopbackHttp: true });
}

function normalizeClientAppUrl(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/#.*$/, '') : '';
  if (!raw) return '';
  const parsed = new URL(raw);
  if (
    parsed.username ||
    parsed.password ||
    raw.includes('?') ||
    /[\s\\]/.test(raw) ||
    (parsed.protocol !== 'https:' &&
      !(
        parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
      ))
  )
    throw new Error('Expected an HTTPS web client URL');
  return raw;
}

function defaultHostName() {
  return hostname().replace(/\.local$/i, '') || 'hi-harness-host';
}

function normalizeSettings(raw) {
  return {
    relayUrl: typeof raw?.relayUrl === 'string' ? raw.relayUrl.trim() : '',
    clientAppUrl: typeof raw?.clientAppUrl === 'string' ? raw.clientAppUrl.trim() : '',
    hostName:
      typeof raw?.hostName === 'string' && raw.hostName.trim()
        ? raw.hostName.trim().slice(0, 64)
        : defaultHostName(),
  };
}

/**
 * Pure Hub Connector: dials outbound from local Runtime Service to a Zero-Knowledge Hub Relay.
 * Zero local HTTP server, zero X.509 cert handling, zero web bundle — strictly connects Host <-> Hub.
 * Security:
 * - hostToken authenticates Host registration (/v1/relay/host) and is NEVER put into QR invites.
 * - Client authentication uses the Runtime Service's own one-time pairCode + Ed25519 device identity inside the QR.
 */
export async function startHubConnector({
  relayUrl,
  hostToken,
  relayAuthToken, // Legacy alias for hostToken
  clientAppUrl,
  hostName,
  remoteTransport,
}) {
  relayUrl = normalizeRelayUrl(relayUrl);
  clientAppUrl = normalizeClientAppUrl(clientAppUrl);
  const effectiveHostToken = hostToken || relayAuthToken || undefined;
  const effectiveHostName = (
    typeof hostName === 'string' && hostName.trim() ? hostName.trim() : defaultHostName()
  ).slice(0, 64);

  if (!remoteTransport) throw new Error('Update Runtime to use secure remote access');
  const secureHost = await remoteTransport.open();

  let hubState = 'connecting';
  let lastError = null;
  let lastErrorAt = null;
  const hubConn = connectHostToHub({
    relayUrl,
    allowInsecureLoopbackHttp: true,
    secureHost,
    // ws supports headers, keeping the host credential out of access-log URLs.
    WebSocketImpl: class extends WebSocket {
      constructor(url) {
        super(url, {
          headers: effectiveHostToken ? { authorization: 'Bearer ' + effectiveHostToken } : {},
          maxPayload: 40 * 1024 * 1024,
        });
        this.on('unexpected-response', (_req, res) => {
          const code = res?.statusCode;
          lastError =
            code === 401 || code === 403
              ? `Hub rejected registration (HTTP ${code}: check Host Auth Token)`
              : `Hub WebSocket rejected (HTTP ${code ?? 'unknown'})`;
          lastErrorAt = new Date().toISOString();
        });
      }
    },
    onState(s) {
      hubState = s;
      if (s === 'connected') {
        lastError = null;
        lastErrorAt = null;
      }
    },
    onError(err) {
      if (!err) {
        lastError = null;
        lastErrorAt = null;
      } else {
        lastError = err.message ?? String(err);
        lastErrorAt = new Date().toISOString();
      }
    },
  });

  async function createHubPairInvite(management) {
    // Runtime Service issues a one-time pairCode; hostToken is NEVER embedded in QR invites.
    // hostName is placed ONLY in the client QR invite and is NEVER sent to the Hub.
    const invite = await management.createPairInvite({ relayUrl, hostName: effectiveHostName });
    const pairingUri = formatHubPairingUri(invite, { allowInsecureLoopbackHttp: true });
    const pairUrl = clientAppUrl
      ? clientAppUrl + '#/pair?d=' + pairingUri.slice('hhpair://v1?d='.length)
      : null;
    const qrDataUrl = await QRCode.toDataURL(
      pairUrl?.startsWith('https://') ? pairUrl : pairingUri,
      { width: 512, margin: 4 },
    );
    return { invite, pairingUri, pairUrl, qrDataUrl };
  }

  return {
    host: secureHost,
    hasHostToken: Boolean(effectiveHostToken),
    relayUrl,
    clientAppUrl: clientAppUrl || null,
    hostName: effectiveHostName,
    get hubState() {
      return hubState;
    },
    get lastError() {
      return lastError;
    },
    get lastErrorAt() {
      return lastErrorAt;
    },
    createHubPairInvite,
    close() {
      hubConn.close();
      secureHost.closeAll();
    },
  };
}

export const hubConnectorExtension = {
  manifest: {
    id: 'hub-connector',
    name: '公网 Hub 接入',
    description: '将本机 Runtime 出站接入端到端加密的 Hub 中继。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Hub Relay Connector',
          description:
            'Connect local Runtime outbound to a Zero-Knowledge Hub Relay with end-to-end encryption.',
        },
      },
    },
    kind: 'extension',
    version: '0.3.0-dev.0',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['http:register', 'storage:read', 'storage:write'],
  },

  async create(api) {
    const options = await resolveRuntimeOptions(api.request);
    const settingsId = 'hub-connector-settings';
    const tokenFile = options.stateDir ? join(options.stateDir, 'host-token.json') : null;
    let loaded = false;
    let revision = null;
    let settings = normalizeSettings(null);
    let savedHostToken = '';
    let active = null;

    async function readSavedHostToken() {
      if (!tokenFile) return '';
      try {
        const parsed = JSON.parse(await readFile(tokenFile, 'utf8'));
        return typeof parsed?.hostToken === 'string' ? parsed.hostToken.trim() : '';
      } catch {
        return '';
      }
    }

    async function persistHostToken(token) {
      savedHostToken = token;
      if (!tokenFile) return;
      await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
      const tmp = `${tokenFile}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify({ hostToken: token }) + '\n', { mode: 0o600 });
      await rename(tmp, tokenFile);
    }

    async function ensureLoaded() {
      if (loaded) return;
      const saved = await api.storage?.get(settingsId).catch(() => null);
      revision = saved?.revision ?? null;
      settings = normalizeSettings(saved?.value);
      savedHostToken = await readSavedHostToken();
      loaded = true;
    }

    async function saveSettings(next) {
      if (api.storage?.put) {
        const updated = await api.storage.put({
          id: settingsId,
          expectedRevision: revision,
          value: next,
        });
        revision = updated.revision;
      }
      settings = next;
    }

    function statusPayload() {
      return {
        connected: Boolean(active),
        hubState: active?.hubState ?? 'disconnected',
        lastError: active?.lastError ?? null,
        lastErrorAt: active?.lastErrorAt ?? null,
        relayUrl: active?.relayUrl ?? (settings.relayUrl || null),
        clientAppUrl: active?.clientAppUrl ?? (settings.clientAppUrl || null),
        hostName: active?.hostName ?? settings.hostName,
        hostId: active?.host.hostId ?? null,
        hasHostToken: Boolean(active?.hasHostToken || savedHostToken),
        settings: {
          relayUrl: settings.relayUrl,
          clientAppUrl: settings.clientAppUrl,
          hostName: settings.hostName,
        },
        devices: active ? active.host.listDevices() : [],
        blocked: active ? active.host.blockedList() : [],
      };
    }

    api.http.register({
      method: 'GET',
      path: '/status',
      async handle() {
        await ensureLoaded();
        return ok({ status: statusPayload() });
      },
    });

    api.http.register({
      method: 'POST',
      path: '/connect',
      async handle(req) {
        if (!req.remoteTransport)
          return fail('runtime_upgrade_required', 'Update Desktop and Runtime before connecting.');
        await ensureLoaded();
        let relayUrl = '';
        try {
          relayUrl = normalizeRelayUrl(req.body?.relayUrl);
        } catch (err) {
          return fail('invalid_url', err?.message ?? 'Invalid Hub Relay URL.');
        }
        if (!relayUrl) return fail('invalid_request', 'Hub Relay URL is required.');

        let clientAppUrl = '';
        if (typeof req.body?.clientAppUrl === 'string' && req.body.clientAppUrl.trim()) {
          try {
            clientAppUrl = normalizeClientAppUrl(req.body.clientAppUrl);
          } catch (err) {
            return fail(
              'invalid_url',
              'Use an HTTPS web client URL or local HTTP for development.',
            );
          }
        }

        const providedHostToken =
          typeof req.body?.hostToken === 'string'
            ? req.body.hostToken.trim()
            : typeof req.body?.relayAuthToken === 'string'
              ? req.body.relayAuthToken.trim()
              : '';
        const hostToken = providedHostToken || savedHostToken;
        if (providedHostToken) await persistHostToken(providedHostToken);

        const hostName =
          typeof req.body?.hostName === 'string' && req.body.hostName.trim()
            ? req.body.hostName.trim().slice(0, 64)
            : defaultHostName();

        await saveSettings({ relayUrl, clientAppUrl, hostName });

        active?.close();
        active = await startHubConnector({
          relayUrl,
          hostToken: hostToken || undefined,
          clientAppUrl: clientAppUrl || undefined,
          hostName,
          remoteTransport: req.remoteTransport,
        });
        return ok({ status: statusPayload() });
      },
    });

    api.http.register({
      method: 'POST',
      path: '/disconnect',
      async handle() {
        await ensureLoaded();
        active?.close();
        active = null;
        return ok({ status: statusPayload() });
      },
    });

    api.http.register({
      method: 'POST',
      path: '/pair-invite',
      async handle(req) {
        await ensureLoaded();
        if (!active) return fail('not_connected', 'Connect to a Hub Relay first.');
        const result = await active.createHubPairInvite(req.remoteTransport);
        return ok({ ...result, status: statusPayload() });
      },
    });

    api.http.register({
      method: 'POST',
      path: '/pair-clear',
      async handle(req) {
        await ensureLoaded();
        if (!active) return ok({ cleared: 0, status: statusPayload() });
        const cleared = await req.remoteTransport.clearPairInvites();
        return ok({ cleared, status: statusPayload() });
      },
    });

    api.http.register({
      method: 'POST',
      path: '/rename-device',
      async handle({ body, remoteTransport }) {
        if (!active) return fail('not_connected', 'Not connected.');
        if (typeof body?.alias !== 'string') return fail('invalid_alias', 'Invalid alias.');
        const device = await remoteTransport.renameDevice(body.deviceId, body.alias);
        return device
          ? ok({ device, status: statusPayload() })
          : fail('not_found', 'Device not found.');
      },
    });

    api.http.register({
      method: 'POST',
      path: '/revoke',
      async handle(req) {
        await ensureLoaded();
        if (!active) return fail('not_connected', 'Not connected.');
        const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
        return ok({
          revoked: await req.remoteTransport.revokeDevice(deviceId),
          status: statusPayload(),
        });
      },
    });

    api.http.register({
      method: 'POST',
      path: '/unblock',
      async handle(req) {
        await ensureLoaded();
        if (!active) return fail('not_connected', 'Not connected.');
        const ip = typeof req.body?.ip === 'string' ? req.body.ip : '';
        return ok({ unblocked: await req.remoteTransport.unblockIp(ip), status: statusPayload() });
      },
    });

    return {
      async stop() {
        active?.close();
        active = null;
      },
    };
  },
};
