import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [mode, output, ...inputs] = process.argv.slice(2);
if (!['unsigned', 'signed'].includes(mode) || inputs.length > 2)
  throw new Error(
    'Usage: package-macos.mjs unsigned|signed [output-directory] [hh.json] [release-config.json]',
  );
const identity = mode === 'unsigned' ? '-' : process.env.IDENTITY;
if (mode === 'signed' && !/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(identity ?? ''))
  throw new Error('Signed packaging requires IDENTITY: the full Developer ID Application identity');
const result = spawnSync(
  process.execPath,
  [
    fileURLToPath(new URL('./macos-app.mjs', import.meta.url)),
    output ?? `.runtime/macos-dist/${mode}`,
    identity,
    ...inputs,
  ],
  { stdio: 'inherit' },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
