import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function installedDataRoot() {
  const pkgDir = dirname(fileURLToPath(import.meta.url));
  const maybeScope = dirname(pkgDir);
  const nodeModules = basename(maybeScope).startsWith('@') ? dirname(maybeScope) : maybeScope;
  if (basename(nodeModules) !== 'node_modules') return undefined;
  const installDir = dirname(nodeModules);
  const npmDir = dirname(installDir);
  const pluginsDir = dirname(npmDir);
  if (basename(npmDir) === 'npm' && basename(pluginsDir) === 'plugins') {
    return dirname(pluginsDir);
  }
  return undefined;
}

function nativeIdentity(request) {
  const { scope, principalId } = request ?? {};
  if (!scope || typeof principalId !== 'string' || !principalId) {
    throw new Error('Mobile QR bridge requires a local Runtime identity');
  }
  const scopeKey = JSON.stringify([scope.tenantId, scope.accountId, scope.agentId]);
  return createHash('sha256')
    .update(JSON.stringify([scopeKey, principalId]))
    .digest('hex');
}

export function resolveRuntimeOptions(request) {
  const root = installedDataRoot() ?? process.env.HH_DEV_DATA_ROOT;
  if (!root) throw new Error('Requires hi harness Runtime');
  return { stateDir: join(resolve(root), 'secure-transport', nativeIdentity(request)) };
}
