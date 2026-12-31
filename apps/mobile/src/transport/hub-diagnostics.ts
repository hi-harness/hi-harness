import type { HubPeerDiagnostic } from '@hi-harness/secure-transport/client';
import * as FS from 'expo-file-system';

declare const process: { env: { EXPO_PUBLIC_HH_ICE_DEBUG?: string } };

let enabled: Promise<boolean> | undefined;
export function hubDebugEnabled() {
  if (process.env.EXPO_PUBLIC_HH_ICE_DEBUG !== '1') return false;
  if (typeof __DEV__ !== 'undefined' && __DEV__) return true;
  // A standalone iPhone debug build can use an embedded Hermes bundle without
  // Metro. Never enable logging on TestFlight or App Store builds.
  return (enabled ??= import('expo-application')
    .then(
      async (app) =>
        (await app.getIosApplicationReleaseTypeAsync()) === app.ApplicationReleaseType.DEVELOPMENT,
    )
    .catch(() => false));
}

const limit = 256 * 1024;
const cache = () => new FS.File(FS.Paths.cache, 'hub-ice.jsonl');
let lines: string[] | undefined;
let size = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  if (lines?.length) cache().write(lines.join(''));
}

export function recordHubDiagnostic(event: HubPeerDiagnostic) {
  if (!lines) {
    const file = cache();
    lines =
      file.exists && file.size <= limit
        ? file
            .textSync()
            .split('\n')
            .filter(Boolean)
            .map((line) => line + '\n')
        : [];
    size = lines.reduce((n, line) => n + line.length, 0);
  }
  const line = JSON.stringify(event) + '\n';
  if (line.length > limit) return;
  lines.push(line);
  size += line.length;
  while (size > limit) size -= lines.shift()!.length;
  timer ??= setTimeout(() => {
    try {
      flush();
    } catch {
      // A full cache must not take down the transport. Retry on manual export.
    }
  }, 250);
}

export function clearHubDiagnostics() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  lines = [];
  size = 0;
  const file = cache();
  if (file.exists) file.delete();
}

export async function shareHubDiagnostics() {
  flush();
  const file = cache();
  if (!file.exists || !file.size) return false;
  const sharing = await import('expo-sharing');
  await sharing.shareAsync(file.uri, { mimeType: 'text/plain', UTI: 'public.plain-text' });
  return true;
}
