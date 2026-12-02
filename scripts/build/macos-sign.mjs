import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const codesign = '/usr/bin/codesign';
const retryWaits = [2_000, 5_000, 0];

export async function signMacOSCode(file, args, { run = spawnSync, wait = delay } = {}) {
  const timestamped = args.includes('--timestamp');
  for (const retryWait of retryWaits) {
    const result = run(codesign, [...args, file], {
      encoding: 'utf8',
      stdio: ['ignore', 'inherit', 'pipe'],
    });
    if (result.error) throw result.error;
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status === 0) break;
    const diagnostic = result.stderr
      .trim()
      .split(/\r?\n/)
      .filter((line) => line !== `${file}: replacing existing signature`);
    if (
      !timestamped ||
      result.status !== 1 ||
      retryWait === 0 ||
      diagnostic.length !== 1 ||
      diagnostic[0] !== `${file}: A timestamp was expected but was not found.`
    )
      throw new Error(
        `codesign failed (${result.status ?? result.signal}): ${file}\n${result.stderr.trimEnd()}`,
      );
    console.warn(`Retrying codesign for ${file} in ${retryWait / 1000}s after a missing timestamp`);
    await wait(retryWait);
  }

  if (!timestamped) return;
  const signature = run(codesign, ['--display', '--verbose=4', file], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (signature.error) throw signature.error;
  if (signature.status !== 0)
    throw new Error(
      `codesign could not display the signature for ${file}: ${signature.stderr.trimEnd()}`,
    );
  if (!/^Timestamp=\S/m.test(signature.stderr))
    throw new Error(`codesign did not embed a secure timestamp in ${file}`);
}
