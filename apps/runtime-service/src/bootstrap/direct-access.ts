import { createHash, createPrivateKey, randomUUID, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  ApplicationError,
  type PairingTicketView,
  type DirectAccessSettingsUpdate,
  type DirectAccessStatusView,
  type DirectAccessTrustMode,
} from '@hi-harness/contracts';
import { readLocalConfigText, readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import {
  directRootPath,
  startGateway,
  type DirectAccessGatewayPort,
  type GatewayDependencies,
  type GatewayHandle,
} from '@hi-harness/gateway';
import { createLogger } from '@hi-harness/observability';
import { importCertificate, importedCertificate, removeCertificate } from './direct-certificate.js';
import { resolveSelfSignedDirect } from './direct-self-signed.js';
import type { DirectAccessFileConfig } from '../api.js';

const DEFAULT_DIRECT_ACCESS_HOST = '0.0.0.0';
const DEFAULT_DIRECT_ACCESS_PORT = 7443;

interface PersistedDirectAccessSettings {
  enabled: boolean;
  host: string;
  port: number;
  customEndpoints: string[];
  serviceName?: string;
  tls?: 'self_signed' | { certificateId: string };
}

interface ResolvedTlsMaterial {
  certFile: string;
  keyFile: string;
  tlsMode: 'self_signed' | 'custom_cert';
  trustMode: DirectAccessTrustMode;
  tlsFingerprintSha256: string;
  expiresAt?: string;
  root?: X509Certificate;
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
  hostName(): string;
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
      'External endpoint must be an exact HTTPS origin',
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

export async function createDirectAccessManager(
  options: DirectAccessManagerOptions,
): Promise<DirectAccessManager> {
  const log = createLogger('runtime-service', { prefix: 'direct-access' });
  const dir = join(options.dataRoot, 'auth', 'direct-access');
  const identityFile = join(dir, 'identity.json');
  const settingsFile = join(dir, 'settings.json');
  const configuredTls = options.initialConfig?.tls ?? options.gatewayTls;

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
        ...(typeof parsed.serviceName === 'string' &&
        parsed.serviceName.trim() &&
        parsed.serviceName.length <= 64 &&
        !/[\x00-\x1f]/.test(parsed.serviceName)
          ? { serviceName: parsed.serviceName.trim() }
          : {}),
        ...(parsed.tls ? { tls: parsed.tls } : {}),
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
  let activeAddressSignature = '';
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
    const customTls =
      settings.tls === 'self_signed'
        ? undefined
        : settings.tls
          ? importedCertificate(dir, settings.tls.certificateId)
          : configuredTls;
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
        expiresAt: new Date(cert.validTo).toISOString(),
      };
    }

    const sans = collectSanEntries(settings.host, discoveredEndpoints, customEndpoints);
    const { certFile, keyFile, root, leaf } = await resolveSelfSignedDirect(dir, runtimeId, sans);
    return {
      certFile,
      keyFile,
      root,
      tlsMode: 'self_signed',
      trustMode: 'pin',
      tlsFingerprintSha256: spkiFingerprintSha256(leaf),
      expiresAt: new Date(leaf.validTo).toISOString(),
    };
  }

  function listenerAddresses() {
    const portForEndpoints = settings.port;
    const discovered = collectDiscoveredEndpoints(
      settings.host,
      settings.port || DEFAULT_DIRECT_ACCESS_PORT,
      resolveLocalIps,
    );
    const custom = settings.customEndpoints;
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
    const allowedOrigins = [
      ...new Set([...(settings.port ? endpoints : custom), ...(options.allowedOrigins ?? [])]),
    ];
    const hosts = [...allowedHosts].sort();
    return {
      discovered,
      allowedHosts: hosts,
      allowedOrigins,
      signature: JSON.stringify([hosts, allowedOrigins.sort()]),
    };
  }

  async function refreshListenerAddresses(): Promise<void> {
    if (!handle) return;
    const { discovered, allowedHosts, allowedOrigins, signature } = listenerAddresses();
    if (signature === activeAddressSignature) return;
    if (!handle.refreshDirectAccess) throw new Error('Cannot refresh Direct listener');
    const tls = await resolveTlsMaterial(discovered, settings.customEndpoints);
    await handle.refreshDirectAccess(allowedHosts, allowedOrigins, tls.root);
    activeTls = tls;
    activeAddressSignature = signature;
  }

  async function stopListener(): Promise<void> {
    const current = handle;
    handle = undefined;
    activeTls = undefined;
    activeAddressSignature = '';
    if (current) {
      await current.close();
    }
  }

  async function startListener(): Promise<void> {
    await stopListener();
    lastError = undefined;
    const { discovered, allowedHosts, allowedOrigins, signature } = listenerAddresses();
    const tls = await resolveTlsMaterial(discovered, settings.customEndpoints);
    try {
      const started = await startGateway(
        {
          surface: 'direct_access',
          host: settings.host,
          port: settings.port,
          tls: { certFile: tls.certFile, keyFile: tls.keyFile },
          ...(tls.root ? { directRoot: tls.root } : {}),
          allowedHosts,
          allowedOrigins,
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
      activeAddressSignature = signature;
      const actualPort = Number(new URL(started.url).port || 443);
      boundPort = actualPort;
      log.info('direct_access.listening', { url: started.url, tlsMode: tls.tlsMode });
    } catch (error) {
      lastError = 'Failed to start direct access listener';
      log.warn('direct_access.start_failed', {
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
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
    const tlsSource =
      settings.tls === 'self_signed'
        ? 'self_signed'
        : settings.tls
          ? 'imported'
          : configuredTls
            ? 'configured'
            : 'self_signed';
    // Opening settings with Direct off must not create a local CA or replace certificates.
    const tls =
      activeTls ??
      (tlsSource === 'self_signed'
        ? undefined
        : await resolveTlsMaterial(discoveredEndpoints, customEndpoints).catch(() => undefined));
    const tlsMode = tls?.tlsMode ?? (tlsSource === 'self_signed' ? 'self_signed' : 'custom_cert');
    const trustMode = tls?.trustMode ?? (tlsMode === 'custom_cert' ? 'ca' : 'pin');
    return {
      enabled: settings.enabled,
      listening: Boolean(handle),
      ...(handle ? { listenAddress: handle.url } : {}),
      port: activePort,
      host: settings.host,
      configuredPort: settings.port,
      ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
      tlsSource,
      hasConfiguredTls: Boolean(configuredTls),
      ...(handle && tls?.root
        ? {
            selfSignedRoot: {
              name: tls.root.subject.slice('CN='.length),
              fingerprintSha256: tls.root.fingerprint256,
              downloadPath: directRootPath,
            },
          }
        : {}),
      ...(tls?.expiresAt ? { certificateExpiresAt: tls.expiresAt } : {}),
      runtimeId,
      hostName: manager.hostName(),
      computerName: cleanHostName(),
      serviceName: settings.serviceName ?? '',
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
    hostName: () => settings.serviceName || cleanHostName(),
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
      return enqueue(async () => {
        // The root QR can be used before the first pairing ticket after a Wi-Fi change.
        if (activeTls?.root) await refreshListenerAddresses();
        return buildStatus();
      });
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
        const serviceName = update.serviceName ?? settings.serviceName;

        const previousSettings = settings;
        const oldId = typeof settings.tls === 'object' ? settings.tls.certificateId : undefined;
        let tls = settings.tls;
        let importedId: string | undefined;
        if (update.tls?.source === 'configured') {
          if (!configuredTls)
            throw new ApplicationError('invalid_request', 'No deployment certificate');
          tls = undefined;
        } else if (update.tls?.source === 'self_signed') {
          tls = 'self_signed';
        } else if (update.tls?.source === 'imported') {
          importedId = await importCertificate(dir, update.tls.certPem, update.tls.keyPem);
          tls = { certificateId: importedId };
        }
        const changedListenerConfig =
          nextHost !== settings.host || nextPort !== settings.port || tls !== settings.tls;
        const previousAddressSignature = activeAddressSignature;

        settings = {
          enabled: nextEnabled,
          host: nextHost,
          port: nextPort,
          customEndpoints: nextCustom,
          ...(serviceName ? { serviceName } : {}),
          ...(tls ? { tls } : {}),
        };
        const restart =
          nextEnabled && (changedListenerConfig || (!handle && update.serviceName === undefined));
        try {
          if (!nextEnabled) {
            lastError = undefined;
            await stopListener();
          } else if (restart) {
            await startListener();
          } else if (update.customEndpoints !== undefined) {
            await refreshListenerAddresses();
          }
          await writePrivateTextFile(settingsFile, JSON.stringify(settings, null, 2) + '\n');
        } catch (error) {
          settings = previousSettings;
          if (restart || !nextEnabled || previousAddressSignature !== activeAddressSignature) {
            await stopListener();
            if (previousSettings.enabled) {
              try {
                await startListener();
              } catch {
                log.warn('direct_access.restore_failed');
              }
            }
          }
          lastError = 'Could not apply Direct settings';
          if (importedId) await removeCertificate(dir, importedId);
          if (!update.tls) throw error;
          throw new ApplicationError('unavailable', lastError);
        }
        if (oldId && tls !== previousSettings.tls) {
          await removeCertificate(dir, oldId).catch(() => log.warn('direct_access.cleanup_failed'));
        }
        return buildStatus();
      });
    },
    async pairingTarget(extraEndpoint) {
      return enqueue(async () => {
        const normalizedExtra = extraEndpoint ? normalizeHttpsOrigin(extraEndpoint) : undefined;
        if (
          normalizedExtra &&
          settings.enabled &&
          !settings.customEndpoints.includes(normalizedExtra)
        ) {
          const next = {
            ...settings,
            customEndpoints: [...settings.customEndpoints, normalizedExtra],
          };
          await writePrivateTextFile(settingsFile, JSON.stringify(next, null, 2) + '\n');
          settings = next;
        }
        await refreshListenerAddresses();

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
