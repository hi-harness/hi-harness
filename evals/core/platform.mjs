import { execFileSync } from 'node:child_process';
import { root } from './files.mjs';

export function gitState(cwd = root) {
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    return { revision: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) };
  } catch {
    // Exported source archives need no Git installation.
    return { revision: null, dirty: null };
  }
}

export function systemEnv(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return {};
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => /^(systemroot|comspec|windir)$/i.test(key)),
  );
}
