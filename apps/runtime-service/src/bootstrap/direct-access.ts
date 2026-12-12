import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { isIP } from 'node:net';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import forge from 'node-forge';
import {
  ApplicationError,
  type PairingTicketView,
  type DirectAccessSettingsUpdate,
  type DirectAccessStatusView,
  type DirectAccessTrustMode,
} from '@hi-harness/contracts';
import { readLocalConfigText, readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import {
  startGateway,
  type DirectAccessGatewayPort,
  type GatewayDependencies,
  type GatewayHandle,
} from '@hi-harness/gateway';
import { createLogger } from '@hi-harness/observability';
import type { DirectAccessFileConfig } from '../api.js';

const DEFAULT_DIRECT_ACCESS_HOST = '0.0.0.0';
const DEFAULT_DIRECT_ACCESS_PORT = 7443;
const CERT_VALIDITY_DAYS = 365;
const CERT_RENEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface PersistedDirectAccessSettings {
  enabled: boolean;
  host: string;
  port: number;
  customEndpoints: string[];
}

interface ResolvedTlsMaterial {
  certFile: string;
  keyFile: string;
  tlsMode: 'self_signed' | 'custom_cert';
  trustMode: DirectAccessTrustMode;
  tlsFingerprintSha256: string;
}

export interface DirectAccessManagerOptions {
  dataRoot: string;
  initialConfig?: DirectAccessFileConfig;
  publicUrl?: string;
  gatewayTls?: { certFile: string; keyFile: string };
  allowedOrigins?: readonly string[];
  syncIntervalMs?: number;
  heartbeatMs?: number;
  /** Optional override for local NIC IP discovery (primarily for deterministic IP-change tests). */
  discoverLocalIps?: () => readonly string[];
  createDirectGatewayDependencies: () => GatewayDependencies;
}

export interface DirectAccessManager extends DirectAccessGatewayPort {
  pairingTarget(
    extraEndpoint?: string,
  ): Promise<Omit<PairingTicketView, 'expiresAt' | 'pairingUri'>>;
  activeStatus(): Promise<DirectAccessStatusView> | undefined;
  startIfEnabled(): Promise<void>;
  close(): Promise<void>;
}

export function normalizeHttpsOrigin(raw: string): string {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    parsed.origin !== trimmed ||
    parsed.username ||
    parsed.password ||
    ['0.0.0.0', '[::]'].includes(parsed.hostname)
  ) {
    throw new ApplicationError(
      'invalid_request',
      `External endpoint must be an exact HTTPS origin: ${trimmed}`,
    );
  }
  return parsed.origin;
}

function normalizeCustomEndpoints(endpoints: readonly string[] | undefined): string[] {
  if (!endpoints?.length) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of endpoints) {
    const normalized = normalizeHttpsOrigin(item);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function discoverLocalIps(): string[] {
  const seen = new Set<string>();
  const ips: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      if (entry.address.startsWith('169.254.')) continue;
      if (!seen.has(entry.address)) {
        seen.add(entry.address);
        ips.push(entry.address);
      }
    }
  }
  return ips;
}

function formatEndpoint(host: string, port: number): string {
  const hostLiteral = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return port === 443 ? `https://${hostLiteral}` : `https://${hostLiteral}:${port}`;
}

function collectDiscoveredEndpoints(
  bindHost: string,
  activePort: number,
  discoverIps: () => readonly string[] = discoverLocalIps,
): string[] {
  if (activePort <= 0) return [];
  if (bindHost === '0.0.0.0' || bindHost === '::') {
    const ips = discoverIps();
    if (ips.length > 0) return ips.map((ip) => formatEndpoint(ip, activePort));
    return [formatEndpoint('127.0.0.1', activePort)];
  }
  return [formatEndpoint(bindHost, activePort)];
}

function collectSanEntries(
  bindHost: string,
  discoveredEndpoints: readonly string[],
  customEndpoints: readonly string[],
): ({ type: 7; ip: string } | { type: 2; value: string })[] {
  const hosts = new Set<string>(['127.0.0.1', '::1', 'localhost']);
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') {
    hosts.add(bindHost.replace(/^\[|\]$/g, ''));
  }
  for (const endpoint of [...discoveredEndpoints, ...customEndpoints]) {
    const parsed = URL.parse(endpoint);
    if (parsed) {
      hosts.add(parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase());
    }
  }
  return [...hosts]
    .sort()
    .map((value) => (isIP(value) ? { type: 7 as const, ip: value } : { type: 2 as const, value }));
}

function spkiFingerprintSha256(cert: X509Certificate): string {
  const spki = cert.publicKey.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(spki).digest('base64url');
}

function cleanHostName(): string {
  return (
    osHostname()
      .replace(/\.local$/i, '')
      .slice(0, 64) || 'hi-harness'
  );
}

async function ensurePersistentRsaKeyPair(keyFile: string) {
  let keyPem = await readOptionalTextFile(keyFile);
  if (!keyPem) {
    const generated = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    keyPem = generated.privateKey;
    await writePrivateTextFile(keyFile, keyPem);
  }
  const nodePrivate = createPrivateKey(keyPem);
  const nodePublic = createPublicKey(nodePrivate);
  const spki = nodePublic.export({ format: 'der', type: 'spki' });
  const pkcs1Pem = String(nodePrivate.export({ format: 'pem', type: 'pkcs1' }));
  const spkiPem = String(nodePublic.export({ format: 'pem', type: 'spki' }));
  return {
    privateKey: forge.pki.privateKeyFromPem(pkcs1Pem),
    publicKey: forge.pki.publicKeyFromPem(spkiPem),
    fingerprint: createHash('sha256').update(spki).digest('base64url'),
  };
}

export async function createDirectAccessManager(
  options: DirectAccessManagerOptions,
): Promise<DirectAccessManager> {
  const log = createLogger('runtime-service', { prefix: 'direct-access' });
  const dir = join(options.dataRoot, 'auth', 'direct-access');
  const identityFile = join(dir, 'identity.json');
  const settingsFile = join(dir, 'settings.json');
  const selfKeyFile = join(dir, 'tls-key.pem');
  const selfCertFile = join(dir, 'tls-cert.pem');
  const selfMetaFile = join(dir, 'tls-meta.json');

  // 1. Persistent runtimeId
  let runtimeId: string;
  const rawIdentity = await readOptionalTextFile(identityFile);
  if (rawIdentity) {
    try {
      const parsed = JSON.parse(rawIdentity) as { runtimeId?: unknown };
      runtimeId =
        typeof parsed.runtimeId === 'string' && parsed.runtimeId.length > 0
          ? parsed.runtimeId
          : randomUUID();
    } catch {
      runtimeId = randomUUID();
    }
  } else {
    runtimeId = randomUUID();
    await writePrivateTextFile(identityFile, JSON.stringify({ runtimeId }, null, 2) + '\n');
  }

  // 2. Load initial settings (persisted settings.json overrides hh.json defaults when present)
  const configDefaults: PersistedDirectAccessSettings = {
    enabled: options.initialConfig?.enabled ?? false,
    host: options.initialConfig?.host ?? DEFAULT_DIRECT_ACCESS_HOST,
    port: options.initialConfig?.port ?? DEFAULT_DIRECT_ACCESS_PORT,
    customEndpoints: normalizeCustomEndpoints(options.initialConfig?.advertisedEndpoints),
  };
  let settings: PersistedDirectAccessSettings = { ...configDefaults };
  const rawSettings = await readOptionalTextFile(settingsFile);
  if (rawSettings) {
    try {
      const parsed = JSON.parse(rawSettings) as Partial<PersistedDirectAccessSettings>;
      settings = {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : configDefaults.enabled,
        host:
          typeof parsed.host === 'string' && isIP(parsed.host) ? parsed.host : configDefaults.host,
        port:
          typeof parsed.port === 'number' &&
          Number.isInteger(parsed.port) &&
          parsed.port >= 0 &&
          parsed.port <= 65535
            ? parsed.port
            : configDefaults.port,
        customEndpoints: Array.isArray(parsed.customEndpoints)
          ? normalizeCustomEndpoints(
              parsed.customEndpoints.filter((item): item is string => typeof item === 'string'),
            )
          : configDefaults.customEndpoints,
      };
    } catch {
      settings = { ...configDefaults };
    }
  }

  let handle: GatewayHandle | undefined;
  let boundPort = settings.port;
  let activeTls: ResolvedTlsMaterial | undefined;
  let activeSanSignature = '';
  let activeAllowedHostsSignature = '';
  let lastError: string | undefined;
  let serialized: Promise<unknown> = Promise.resolve();
  const resolveLocalIps = options.discoverLocalIps ?? discoverLocalIps;

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = serialized.then(operation, operation);
    serialized = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function resolveTlsMaterial(
    discoveredEndpoints: readonly string[],
    customEndpoints: readonly string[],
  ): Promise<ResolvedTlsMaterial> {
    const customTls = options.initialConfig?.tls ?? options.gatewayTls;
    if (customTls) {
      const [certPem, keyPem] = await Promise.all([
        readLocalConfigText(customTls.certFile),
        readLocalConfigText(customTls.keyFile),
      ]);
      if (!certPem || !keyPem) {
        throw new ApplicationError('invalid_request', 'Missing TLS certificate or key file');
      }
      const cert = new X509Certificate(certPem);
      const key = createPrivateKey(keyPem);
      if (!cert.checkPrivateKey(key)) {
        throw new ApplicationError('invalid_request', 'TLS certificate does not match private key');
      }
      const trustMode: DirectAccessTrustMode = cert.subject === cert.issuer ? 'pin' : 'ca';
      return {
        certFile: customTls.certFile,
        keyFile: customTls.keyFile,
        tlsMode: 'custom_cert',
        trustMode,
        tlsFingerprintSha256: spkiFingerprintSha256(cert),
      };
    }

    const keys = await ensurePersistentRsaKeyPair(selfKeyFile);
    const sans = collectSanEntries(settings.host, discoveredEndpoints, customEndpoints);
    const sanSignature = JSON.stringify(sans);
    const existingCertPem = await readOptionalTextFile(selfCertFile);
    const existingMetaRaw = await readOptionalTextFile(selfMetaFile);
    let needsResign = true;
    if (existingCertPem && existingMetaRaw) {
      try {
        const cert = new X509Certificate(existingCertPem);
        const meta = JSON.parse(existingMetaRaw) as { sanSignature?: string };
        const validToMs = Date.parse(cert.validTo);
        if (
          meta.sanSignature === sanSignature &&
          spkiFingerprintSha256(cert) === keys.fingerprint &&
          Number.isFinite(validToMs) &&
          validToMs - Date.now() > CERT_RENEW_WINDOW_MS
        ) {
          needsResign = false;
        }
      } catch {
        needsResign = true;
      }
    }

    if (needsResign) {
      const nowMs = Date.now();
      const cert = forge.pki.createCertificate();
      cert.publicKey = keys.publicKey;
      // Positive 16-byte serial number (leading 01 prevents negative ASN.1 integer).
      cert.serialNumber = '01' + randomBytes(15).toString('hex');
      cert.validity.notBefore = new Date(nowMs - 5 * 60_000);
      cert.validity.notAfter = new Date(nowMs + CERT_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
      const attrs = [{ name: 'commonName', value: `hi-harness-${runtimeId.slice(0, 12)}` }];
      cert.setSubject(attrs);
      cert.setIssuer(attrs);
      cert.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: sans },
      ]);
      cert.sign(keys.privateKey, forge.md.sha256.create());
      const pem = forge.pki.certificateToPem(cert);
      await writePrivateTextFile(selfCertFile, pem);
      await writePrivateTextFile(
        selfMetaFile,
        JSON.stringify({ sanSignature, expiresAt: cert.validity.notAfter.toISOString() }, null, 2) +
          '\n',
      );
    }

    return {
      certFile: selfCertFile,
      keyFile: selfKeyFile,
      tlsMode: 'self_signed',
      trustMode: 'pin',
      tlsFingerprintSha256: keys.fingerprint,
    };
  }

  function computeAllowedHostsAndOrigins(
    portForEndpoints: number,
    discovered: readonly string[],
    custom: readonly string[],
  ) {
    const endpoints = [...new Set([...custom, ...discovered])];
    const allowedHosts = new Set<string>(['127.0.0.1', '::1', 'localhost']);
    if (portForEndpoints > 0) {
      allowedHosts.add(`127.0.0.1:${portForEndpoints}`);
      allowedHosts.add(`[::1]:${portForEndpoints}`);
      allowedHosts.add(`localhost:${portForEndpoints}`);
    }
    if (settings.host !== '0.0.0.0' && settings.host !== '::') {
      const hostBare = settings.host.replace(/^\[|\]$/g, '').toLowerCase();
      allowedHosts.add(hostBare);
      if (portForEndpoints > 0) {
        allowedHosts.add(
          new URL(formatEndpoint(settings.host, portForEndpoints)).host.toLowerCase(),
        );
      }
    }
    for (const endpoint of endpoints) {
      const parsed = URL.parse(endpoint);
      if (parsed) {
        allowedHosts.add(parsed.host.toLowerCase());
        allowedHosts.add(parsed.hostname.toLowerCase());
      }
    }
    const allowedOrigins = [...new Set([...endpoints, ...(options.allowedOrigins ?? [])])];
    return { endpoints, allowedHosts: [...allowedHosts], allowedOrigins };
  }

  async function stopListener(): Promise<void> {
    const current = handle;
    handle = undefined;
    activeSanSignature = '';
    activeAllowedHostsSignature = '';
    if (current) {
      await current.close();
    }
  }

  async function startListener(): Promise<void> {
    await stopListener();
    lastError = undefined;
    const probePort = settings.port > 0 ? settings.port : DEFAULT_DIRECT_ACCESS_PORT;
    const preDiscovered = collectDiscoveredEndpoints(settings.host, probePort, resolveLocalIps);
    const tls = await resolveTlsMaterial(preDiscovered, settings.customEndpoints);
    const sanSignature = JSON.stringify(
      collectSanEntries(settings.host, preDiscovered, settings.customEndpoints),
    );
    const { allowedHosts, allowedOrigins } = computeAllowedHostsAndOrigins(
      settings.port,
      preDiscovered,
      settings.customEndpoints,
    );
    const allowedHostsSignature = JSON.stringify([...allowedHosts].sort());
    const effectiveAllowedOrigins =
      settings.port > 0
        ? allowedOrigins
        : [...new Set([...settings.customEndpoints, ...(options.allowedOrigins ?? [])])];
    try {
      const started = await startGateway(
        {
          surface: 'direct_access',
          host: settings.host,
          port: settings.port,
          tls: { certFile: tls.certFile, keyFile: tls.keyFile },
          allowedHosts,
          allowedOrigins: effectiveAllowedOrigins,
          ...(options.syncIntervalMs !== undefined
            ? { syncIntervalMs: options.syncIntervalMs }
            : {}),
          ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
          maxConnections: 128,
          maxSyncConnections: 100,
        },
        options.createDirectGatewayDependencies(),
      );
      handle = started;
      activeTls = tls;
      activeSanSignature = sanSignature;
      activeAllowedHostsSignature = allowedHostsSignature;
      const actualPort = Number(new URL(started.url).port || 443);
      boundPort = actualPort;
      log.info('direct_access.listening', { url: started.url, tlsMode: tls.tlsMode });
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Failed to start direct access listener';
      log.warn('direct_access.start_failed', { error: lastError });
      throw error;
    }
  }

  async function buildStatus(): Promise<DirectAccessStatusView> {
    const activePort = handle ? boundPort : settings.port;
    const discoveredEndpoints = collectDiscoveredEndpoints(
      settings.host,
      activePort,
      resolveLocalIps,
    );
    const customEndpoints = [...settings.customEndpoints];
    const endpoints = [...new Set([...customEndpoints, ...discoveredEndpoints])];
    const tls =
      activeTls ??
      (await resolveTlsMaterial(discoveredEndpoints, customEndpoints).catch(() => undefined));
    const tlsMode =
      tls?.tlsMode ??
      (options.initialConfig?.tls || options.gatewayTls ? 'custom_cert' : 'self_signed');
    const trustMode = tls?.trustMode ?? (tlsMode === 'custom_cert' ? 'ca' : 'pin');
    return {
      enabled: settings.enabled,
      listening: Boolean(handle),
      ...(handle ? { listenAddress: handle.url } : {}),
      port: activePort,
      runtimeId,
      hostName: cleanHostName(),
      tlsMode,
      trustMode,
      ...(tls?.tlsFingerprintSha256 ? { tlsFingerprintSha256: tls.tlsFingerprintSha256 } : {}),
      discoveredEndpoints,
      customEndpoints,
      endpoints,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  const manager: DirectAccessManager = {
    runtimeId,
    async startIfEnabled() {
      await enqueue(async () => {
        if (!settings.enabled) return;
        await startListener();
      });
    },
    // Session refresh must not wait behind shutdown of its own HTTP listener.
    activeStatus: () => (handle && activeTls ? buildStatus() : undefined),
    async status() {
      return enqueue(() => buildStatus());
    },
    async updateSettings(update: DirectAccessSettingsUpdate) {
      return enqueue(async () => {
        const nextHost = update.host ?? settings.host;
        if (!isIP(nextHost)) {
          throw new ApplicationError('invalid_request', 'Direct access host must be an IP address');
        }
        const nextPort = update.port ?? settings.port;
        const nextCustom =
          update.customEndpoints !== undefined
            ? normalizeCustomEndpoints(update.customEndpoints)
            : settings.customEndpoints;
        const nextEnabled = update.enabled ?? settings.enabled;

        const changedListenerConfig =
          nextHost !== settings.host ||
          nextPort !== settings.port ||
          JSON.stringify(nextCustom) !== JSON.stringify(settings.customEndpoints);

        const previousSettings = settings;
        const nextSettings: PersistedDirectAccessSettings = {
          enabled: nextEnabled,
          host: nextHost,
          port: nextPort,
          customEndpoints: nextCustom,
        };

        settings = nextSettings;
        if (!nextEnabled) {
          lastError = undefined;
          await stopListener();
        } else if (!handle || changedListenerConfig) {
          try {
            await startListener();
          } catch (error) {
            const failureMessage = lastError;
            settings = previousSettings;
            if (previousSettings.enabled) {
              await startListener().catch(() => {});
              if (handle) lastError = failureMessage;
            }
            throw error;
          }
        }
        await writePrivateTextFile(settingsFile, JSON.stringify(settings, null, 2) + '\n');
        return buildStatus();
      });
    },
    async pairingTarget(extraEndpoint) {
      return enqueue(async () => {
        const normalizedExtra = extraEndpoint ? normalizeHttpsOrigin(extraEndpoint) : undefined;
        let needsListenerRestart = false;
        // If running a self-signed direct listener and caller passes a new external endpoint
        // (e.g., cloud server public EIP via CLI --endpoint), ensure SAN and allowedHosts cover it.
        if (
          normalizedExtra &&
          settings.enabled &&
          !settings.customEndpoints.includes(normalizedExtra)
        ) {
          settings = {
            ...settings,
            customEndpoints: [...settings.customEndpoints, normalizedExtra],
          };
          await writePrivateTextFile(settingsFile, JSON.stringify(settings, null, 2) + '\n');
          needsListenerRestart = true;
        }

        // Also ensure that if local network interfaces changed (e.g., laptop switched Wi-Fi),
        // the active TLS certificate SANs and Gateway allowedHosts match the endpoints written
        // into the new pairing ticket before returning it.
        if (settings.enabled && handle && !needsListenerRestart) {
          const probePort = settings.port > 0 ? settings.port : DEFAULT_DIRECT_ACCESS_PORT;
          const freshDiscovered = collectDiscoveredEndpoints(
            settings.host,
            probePort,
            resolveLocalIps,
          );
          const freshSanSignature = JSON.stringify(
            collectSanEntries(settings.host, freshDiscovered, settings.customEndpoints),
          );
          const { allowedHosts: freshAllowedHosts } = computeAllowedHostsAndOrigins(
            settings.port,
            freshDiscovered,
            settings.customEndpoints,
          );
          const freshAllowedHostsSignature = JSON.stringify([...freshAllowedHosts].sort());
          if (
            freshSanSignature !== activeSanSignature ||
            freshAllowedHostsSignature !== activeAllowedHostsSignature
          ) {
            needsListenerRestart = true;
          }
        }

        if (needsListenerRestart && handle) {
          await startListener();
        }

        const current = await buildStatus();
        let endpoints: string[];
        let trustMode: DirectAccessTrustMode;
        let tlsFingerprintSha256: string | undefined;

        if (current.listening) {
          endpoints = normalizedExtra
            ? [...new Set([normalizedExtra, ...current.endpoints])]
            : [...current.endpoints];
          trustMode = current.trustMode;
          tlsFingerprintSha256 = trustMode === 'pin' ? current.tlsFingerprintSha256 : undefined;
        } else if (options.publicUrl) {
          endpoints = normalizedExtra
            ? [...new Set([normalizedExtra, options.publicUrl])]
            : [options.publicUrl];
          trustMode = 'ca';
          tlsFingerprintSha256 = undefined;
        } else {
          throw new ApplicationError(
            'unavailable',
            'Enable direct access before generating a pairing code',
          );
        }

        return {
          runtimeId,
          hostName: current.hostName,
          trustMode,
          ...(trustMode === 'pin' && tlsFingerprintSha256 ? { tlsFingerprintSha256 } : {}),
          endpoints,
        };
      });
    },
    async buildPairingTicket(issued, extraEndpoint) {
      const target = await manager.pairingTarget(extraEndpoint);
      const payload = {
        v: 1,
        rid: runtimeId,
        name: target.hostName,
        code: issued.pairingCode,
        trustMode: target.trustMode,
        ...(target.tlsFingerprintSha256 ? { fp: target.tlsFingerprintSha256 } : {}),
        eps: target.endpoints,
        exp: Math.floor(Date.parse(issued.expiresAt) / 1000),
      };
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      return { ...target, pairingUri: `hhpair://v1?d=${encoded}`, expiresAt: issued.expiresAt };
    },
    async close() {
      await enqueue(async () => {
        await stopListener();
      });
    },
  };
  return manager;
}
