import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export function desktopStateDirectory(directory, connection, source) {
  const scope = connection.scope;
  const agentId = connection.agentId ?? 'default';
  if (
    scope &&
    (!['tenantId', 'accountId', 'agentId'].every(
      (key) => typeof scope[key] === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(scope[key]),
    ) ||
      scope.agentId !== agentId)
  )
    throw new Error('invalid_desktop_scope');
  // New connection files have a stable scope across credential rotation. Older
  // files fall back to credential isolation instead of sharing an anonymous queue.
  const identity = [
    connection.url,
    scope ? [scope.tenantId, scope.accountId, scope.agentId] : [connection.token, agentId],
    source.connectionId,
    source.deviceId,
  ];
  return join(
    directory,
    'scopes',
    createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
  );
}

export function desktopMode(args) {
  if (args.some((arg) => !['--collect', '--chat-only'].includes(arg)) || new Set(args).size > 1)
    throw new Error('Usage: pnpm desktop:native:dev [--collect | --chat-only]');
  return args.includes('--chat-only') ? 'chat-only' : 'collect';
}

export async function desktopSource(settings, mode) {
  const fallback = {
    connectionId: 'desktop-dev',
    deviceId: 'local-mac',
  };
  if (mode === 'chat-only') return fallback;
  if (!settings.ingestionFile) throw new Error('desktop_ingestion_configuration_required');
  const { macos } = JSON.parse(await readFile(settings.ingestionFile, 'utf8'));
  if (
    !macos ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(macos.connectionId) ||
    typeof macos.deviceId !== 'string' ||
    !macos.deviceId.trim()
  )
    throw new Error('desktop_macos_source_required');
  return { connectionId: macos.connectionId, deviceId: macos.deviceId };
}
