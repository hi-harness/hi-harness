import { homedir, tmpdir } from 'node:os';

export interface DeviceRedactionOptions {
  workspaceRoots?: readonly string[];
  extraHostRoots?: readonly string[];
  transformMessage?: (
    message: Record<string, unknown>,
    conversationId?: string,
    history?: boolean,
  ) => Record<string, unknown>;
}

const DIRECTORY_KEYS = new Set([
  'cwd',
  'workdir',
  'workingDirectory',
  'working_directory',
  'directory',
  'dir',
  'fileRoot',
  'file_root',
  'workspace',
  'workspaceRoot',
  'root',
]);

const PATH_KEYS = new Set([
  ...DIRECTORY_KEYS,
  'path',
  'filePath',
  'file_path',
  'targetPath',
  'target_path',
  'sourcePath',
  'source_path',
  'absPath',
  'absolutePath',
]);

const GENERIC_HOST_PATH_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // macOS private/var temporary directories (e.g. /private/var/folders/.../T/<dir> or /var/folders/.../T/<dir>)
  {
    pattern: /(?:\/private)?\/var\/folders\/[^/\s"'`<>]+\/[^/\s"'`<>]+\/T\/[^/\s"'`<>]+/g,
    replacement: '<host-tmp>',
  },
  // POSIX user home prefixes (/Users/<name> or /home/<name>)
  {
    pattern: /\/(?:Users|home)\/[^/\s"'`<>]+/g,
    replacement: '~',
  },
  // Windows user home prefixes (C:\Users\<name>, C:\\Users\\<name>, or C:/Users/<name>)
  {
    pattern: /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"'`<>]+/g,
    replacement: '~',
  },
];

function isAbsoluteHostPath(value: string): boolean {
  if (!value || value.length < 2) return false;
  if (value.startsWith('/')) {
    // Ignore short API routes like /v1/... or URL paths without typical host roots
    return (
      /^\/(?:Users|home|private|var|tmp|opt|mnt|Volumes|srv|etc|root|Workspace|workspaces|app|data)(?:\/|$)/.test(
        value,
      ) || /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\//.test(value)
    );
  }
  return /^[A-Za-z]:[\\/]/.test(value);
}

function stripTrailingSeparators(value: string): string {
  return value.replace(/[\\/]+$/, '');
}

function expandRootVariants(rawRoot: string): string[] {
  const cleaned = stripTrailingSeparators(rawRoot.trim());
  if (!cleaned || cleaned === '/' || cleaned.length < 2) return [];
  const variants = new Set<string>();
  const addSlashForms = (candidate: string) => {
    const trimmed = stripTrailingSeparators(candidate);
    if (!trimmed || trimmed === '/') return;
    variants.add(trimmed);
    const forward = trimmed.replaceAll('\\', '/');
    variants.add(forward);
    if (/^[A-Za-z]:\//.test(forward)) {
      const back = forward.replaceAll('/', '\\');
      variants.add(back);
      variants.add(back.replaceAll('\\', '\\\\'));
    }
  };
  addSlashForms(cleaned);
  // macOS realpath aliases (/private/var <-> /var, /private/tmp <-> /tmp)
  if (cleaned.startsWith('/private/var/')) {
    addSlashForms(cleaned.slice('/private'.length));
  } else if (cleaned.startsWith('/var/')) {
    addSlashForms('/private' + cleaned);
  }
  if (cleaned.startsWith('/private/tmp/') || cleaned === '/private/tmp') {
    addSlashForms(cleaned.slice('/private'.length));
  } else if (cleaned.startsWith('/tmp/') || cleaned === '/tmp') {
    addSlashForms('/private' + cleaned);
  }
  return [...variants];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectRootsFromObject(value: unknown, target: Set<string>, depth = 0): void {
  if (depth > 8 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectRootsFromObject(item, target, depth + 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.fileRoots)) {
    for (const root of obj.fileRoots) {
      if (typeof root === 'string' && root.trim()) {
        for (const variant of expandRootVariants(root)) target.add(variant);
      }
    }
  }
  for (const [key, entry] of Object.entries(obj)) {
    if (key === 'messages' || key === 'text' || key === 'displayText') continue;
    if (typeof entry === 'string' && DIRECTORY_KEYS.has(key) && isAbsoluteHostPath(entry)) {
      for (const variant of expandRootVariants(entry)) target.add(variant);
    } else if (entry && typeof entry === 'object') {
      collectRootsFromObject(entry, target, depth + 1);
    }
  }
}

function buildReplacementTable(
  value: unknown,
  options?: DeviceRedactionOptions,
): {
  workspaceRoots: string[];
  hostRoots: string[];
} {
  const workspaceSet = new Set<string>();
  for (const root of options?.workspaceRoots ?? []) {
    for (const variant of expandRootVariants(root)) workspaceSet.add(variant);
  }
  collectRootsFromObject(value, workspaceSet);

  const hostSet = new Set<string>();
  const defaultHostRoots = [homedir(), tmpdir(), ...(options?.extraHostRoots ?? [])];
  for (const root of defaultHostRoots) {
    if (!root) continue;
    for (const variant of expandRootVariants(root)) {
      if (!workspaceSet.has(variant)) hostSet.add(variant);
    }
  }

  return {
    workspaceRoots: [...workspaceSet].sort((a, b) => b.length - a.length),
    hostRoots: [...hostSet].sort((a, b) => b.length - a.length),
  };
}

function redactStringValue(
  input: string,
  workspaceRoots: readonly string[],
  hostRoots: readonly string[],
  isPathField: boolean,
): string {
  if (!input) return input;
  let result = input;

  // 1. Replace workspace roots first (longest prefix first) so workspace paths stay readable.
  for (const root of workspaceRoots) {
    if (!result.includes(root)) continue;
    if (result === root || result === `${root}/` || result === `${root}\\`) {
      return isPathField ? 'workspace' : 'workspace';
    }
    // Prefix with separator -> workspace-relative path
    const sepPattern = new RegExp(`${escapeRegExp(root)}(?:\\\\\\\\|\\\\|\\/)`, 'g');
    result = result.replace(sepPattern, isPathField ? '' : './');
    // Bare exact occurrence inside larger text (e.g. "cd /path/to/workspace && ls")
    const barePattern = new RegExp(`${escapeRegExp(root)}(?=$|[\\s"'\\x60,:;)}\\]])`, 'g');
    result = result.replace(barePattern, 'workspace');
  }

  // 2. Replace explicit host roots (homedir / tmpdir / dataRoot)
  for (const root of hostRoots) {
    if (!result.includes(root)) continue;
    const isTmp = /(?:^|\/)(?:private\/)?(?:var\/folders|tmp)(?:\/|$)/i.test(
      root.replaceAll('\\', '/'),
    );
    const replacement = isTmp ? '<host-tmp>' : '~';
    const sepPattern = new RegExp(`${escapeRegExp(root)}(?:\\\\\\\\|\\\\|\\/)`, 'g');
    result = result.replace(sepPattern, `${replacement}/`);
    const barePattern = new RegExp(`${escapeRegExp(root)}(?=$|[\\s"'\\x60,:;)}\\]])`, 'g');
    result = result.replace(barePattern, replacement);
  }

  // 3. Scrub any remaining generic absolute host user/temp paths inside system fields
  for (const { pattern, replacement } of GENERIC_HOST_PATH_PATTERNS) {
    result = result.replace(pattern, replacement);
  }

  return result;
}

function redactArtifactRecord(
  artifact: Record<string, unknown>,
  workspaceRoots: readonly string[],
  hostRoots: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(artifact)) {
    if (key === 'fileRoot' || key === 'file_root') continue;
    if (key === 'path' && typeof entry === 'string') {
      const redacted = redactStringValue(entry, workspaceRoots, hostRoots, true);
      // If path is still absolute after root stripping, expose only basename to remote devices.
      if (isAbsoluteHostPath(redacted)) {
        const parts = redacted.split(/[\\/]/).filter(Boolean);
        next[key] = parts[parts.length - 1] ?? 'file';
      } else {
        next[key] = redacted;
      }
      continue;
    }
    next[key] = redactSystemTree(entry, workspaceRoots, hostRoots, key);
  }
  return next;
}

function redactSystemTree(
  value: unknown,
  workspaceRoots: readonly string[],
  hostRoots: readonly string[],
  currentKey?: string,
  depth = 0,
): unknown {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactStringValue(
      value,
      workspaceRoots,
      hostRoots,
      Boolean(currentKey && PATH_KEYS.has(currentKey)),
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (currentKey === 'artifacts' && item && typeof item === 'object' && !Array.isArray(item)) {
        return redactArtifactRecord(item as Record<string, unknown>, workspaceRoots, hostRoots);
      }
      return redactSystemTree(item, workspaceRoots, hostRoots, currentKey, depth + 1);
    });
  }
  if (typeof value !== 'object') return value;

  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (key === 'fileRoots' || key === 'fileRoot' || key === 'file_root') continue;
    out[key] = redactSystemTree(entry, workspaceRoots, hostRoots, key, depth + 1);
  }
  return out;
}

function redactMessageRecord(
  message: unknown,
  workspaceRoots: readonly string[],
  hostRoots: readonly string[],
  transformMessage: DeviceRedactionOptions['transformMessage'],
  conversationId: string | undefined,
  history: boolean,
): unknown {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  const transformed = transformMessage
    ? transformMessage(message as Record<string, unknown>, conversationId, history)
    : (message as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(transformed)) {
    // Preserve user-authored and assistant prose verbatim; redact only system metadata fields.
    if (key === 'text' || key === 'displayText') {
      out[key] = entry;
    } else if (key === 'artifacts' && Array.isArray(entry)) {
      out[key] = entry.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? redactArtifactRecord(item as Record<string, unknown>, workspaceRoots, hostRoots)
          : item,
      );
    } else if (key === 'fileRoots' || key === 'fileRoot') {
      continue;
    } else if (
      key === 'events' ||
      key === 'approvals' ||
      key === 'pendingApprovals' ||
      key === 'details' ||
      key === 'toolCalls'
    ) {
      out[key] = redactSystemTree(entry, workspaceRoots, hostRoots, key);
    } else {
      out[key] = entry;
    }
  }
  return out;
}

/**
 * Redacts host workspace and filesystem absolute paths from system-generated fields
 * before returning conversation snapshots, runs, approvals, artifacts, or sync payloads
 * to a remote device session (across both direct_access and loopback/publicUrl surfaces).
 */
export function redactDevicePayload<T>(value: T, options?: DeviceRedactionOptions): T {
  if (!value || typeof value !== 'object') return value;

  const { workspaceRoots, hostRoots } = buildReplacementTable(value, options);

  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if ('artifactId' in rec || 'fileRoot' in rec) {
          return redactArtifactRecord(rec, workspaceRoots, hostRoots);
        }
        return redactDevicePayload(item, options);
      }
      return item;
    }) as unknown as T;
  }

  const obj = value as Record<string, unknown>;

  // Single artifact object
  if ('artifactId' in obj && !('messages' in obj) && !('events' in obj)) {
    return redactArtifactRecord(obj, workspaceRoots, hostRoots) as unknown as T;
  }

  // Wrapper { items: [...] } (e.g. GET /v1/conversations/:id/artifacts or sync changes)
  if (
    Array.isArray(obj.items) &&
    !('conversationId' in obj) &&
    !('messages' in obj) &&
    !('events' in obj)
  ) {
    return {
      ...obj,
      items: obj.items.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const rec = item as Record<string, unknown>;
        if ('artifactId' in rec || 'fileRoot' in rec) {
          return redactArtifactRecord(rec, workspaceRoots, hostRoots);
        }
        if ('conversationId' in rec || 'events' in rec || 'turns' in rec || 'run' in rec) {
          return redactDevicePayload(rec, options);
        }
        return item;
      }),
    } as unknown as T;
  }

  // ChatSnapshot / ConversationRun / SyncSnapshot
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (key === 'fileRoots' || key === 'fileRoot' || key === 'file_root') {
      continue;
    }
    if (key === 'messages' && Array.isArray(entry)) {
      out[key] = entry.map((m) =>
        redactMessageRecord(
          m,
          workspaceRoots,
          hostRoots,
          options?.transformMessage,
          typeof obj.conversationId === 'string' ? obj.conversationId : undefined,
          obj.purpose === 'history',
        ),
      );
      continue;
    }
    if (key === 'artifacts' && Array.isArray(entry)) {
      out[key] = entry.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? redactArtifactRecord(item as Record<string, unknown>, workspaceRoots, hostRoots)
          : item,
      );
      continue;
    }
    if (
      key === 'events' ||
      key === 'pendingApprovals' ||
      key === 'approvals' ||
      key === 'turns' ||
      key === 'runs' ||
      key === 'run' ||
      key === 'items' ||
      key === 'session' ||
      key === 'details' ||
      key === 'input' ||
      key === 'output' ||
      key === 'request' ||
      PATH_KEYS.has(key)
    ) {
      out[key] = redactSystemTree(entry, workspaceRoots, hostRoots, key);
      continue;
    }
    out[key] = entry;
  }
  return out as T;
}
