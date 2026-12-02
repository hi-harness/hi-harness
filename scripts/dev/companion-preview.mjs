import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { root } from './workspaces.mjs';

const app = join(root, '.runtime/companion-preview/HHCompanion.app');
for (const [command, args] of [
  [
    process.execPath,
    ['scripts/build/macos-collector.mjs', app, '-', '--development', '--dev-server'],
  ],
  ['open', ['-n', app, '--args', '--companion-preview']],
]) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.info('桌宠外观预览已打开（示例事项，不连接账号或 Runtime）。');
