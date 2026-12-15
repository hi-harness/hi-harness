import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileRoot = fileURLToPath(new URL('..', import.meta.url));
const monorepoRoot = path.resolve(mobileRoot, '../..');
const entryFile = path.relative(monorepoRoot, path.join(mobileRoot, 'index.js'));
const scratch = mkdtempSync(path.join(tmpdir(), 'hh-mobile-bundle-'));
const expoBin = path.join(mobileRoot, 'node_modules', '.bin', 'expo');

try {
  for (const platform of ['ios', 'android']) {
    const outFile = path.join(scratch, `${platform}.bundle`);
    execFileSync(
      expoBin,
      [
        'export:embed',
        '--entry-file',
        entryFile,
        '--platform',
        platform,
        '--dev',
        'false',
        '--bundle-output',
        outFile,
      ],
      {
        cwd: mobileRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          EXPO_NO_TELEMETRY: '1',
          CI: '1',
        },
      },
    );
    const bytes = statSync(outFile).size;
    console.info(`Verified ${platform} bundle (${bytes} bytes)`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
