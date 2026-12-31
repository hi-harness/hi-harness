import { join } from 'node:path';
import {
  ApplicationError,
  type HubAdvancedSettings,
  type HubAccessSettingsUpdate,
} from '@hi-harness/contracts';
import { publishPrivateEntries, readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import { isHubStunHost } from '@hi-harness/secure-transport';

const primary = 'hub.json';
const extra = 'hub-advanced.json';

export function stunOverride(value: HubAdvancedSettings['stun']) {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApplicationError('invalid_request', 'Invalid Hub discovery settings');
  const { host, port } = value;
  if (
    (host !== undefined && !isHubStunHost(host)) ||
    (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
  )
    throw new ApplicationError('invalid_request', 'Invalid Hub discovery endpoint');
  if (host !== undefined || port !== undefined)
    return { ...(host ? { host } : {}), ...(port ? { port } : {}) };
}

// Older Runtimes rewrite hub.json from a fixed set of keys. Keep advanced settings
// separate so that saving in an older app preserves them, even across a rollback.
export async function openHubPreferences(directory: string) {
  const [saved, settings] = await Promise.all(
    [primary, extra].map((name) => readOptionalTextFile(join(directory, name))),
  );
  const overrides: HubAccessSettingsUpdate = saved ? JSON.parse(saved) : {};
  let advanced: HubAdvancedSettings & { relayUrl?: string; cloudflareStunFor?: string } = {};
  let extensions: Record<string, unknown> = {};
  if (settings) {
    try {
      const parsed = JSON.parse(settings);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        (parsed.cloudflareStunFor !== undefined && typeof parsed.cloudflareStunFor !== 'string') ||
        (parsed.forceRelay !== undefined && typeof parsed.forceRelay !== 'boolean')
      )
        throw new Error('Invalid Hub preferences');
      const { forceRelay, relayUrl, stun: discovery, cloudflareStunFor, ...other } = parsed;
      const stun = stunOverride(discovery);
      advanced = {
        forceRelay: forceRelay === true,
        cloudflareStunFor,
        ...(stun ? { relayUrl, stun } : {}),
      };
      // Preserve fields written by a newer Runtime without exposing them to clients.
      extensions = other;
    } catch {
      // A damaged optional file should neither block startup nor enable probing.
      console.warn('Invalid Hub advanced settings. Using relay until the settings are saved.');
      advanced = { forceRelay: true };
    }
  }
  let current = settings;
  return {
    overrides,
    preferRelay: advanced.forceRelay === true || overrides.forceRelay === true,
    stunFor(url: string) {
      return advanced.relayUrl === url ? advanced.stun : undefined;
    },
    // Keep consent bound to its origin even if an older Runtime rewrites the STUN override.
    usesCloudflare(url: string) {
      return !!url && advanced.cloudflareStunFor === url;
    },
    async save(
      base: Pick<HubAccessSettingsUpdate, 'enabled' | 'relayUrl' | 'hostToken'>,
      url: string,
      { forceRelay, stun, cloudflareStun }: HubAdvancedSettings,
    ) {
      const content = JSON.stringify(base) + '\n';
      const next =
        forceRelay || stun || cloudflareStun || Object.keys(extensions).length
          ? JSON.stringify({
              ...extensions,
              ...(forceRelay ? { forceRelay } : {}),
              ...(cloudflareStun ? { cloudflareStunFor: url } : {}),
              ...(stun ? { relayUrl: url, stun } : {}),
            }) + '\n'
          : null;
      if (current === next) return writePrivateTextFile(join(directory, primary), content);
      await publishPrivateEntries(directory, async (staging) => {
        await writePrivateTextFile(join(staging, primary), content);
        if (!next) return [extra];
        await writePrivateTextFile(join(staging, extra), next);
        return [];
      });
      current = next;
    },
  };
}
