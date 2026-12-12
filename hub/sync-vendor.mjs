// Ship only URI formatting and the outbound relay protocol. Runtime owns the E2EE host.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../packages/secure-transport/dist/', import.meta.url));
for (const connector of ['plugin', 'direct-plugin']) {
  const direct = connector === 'direct-plugin';
  await build({
    absWorkingDir: directory,
    stdin: {
      contents: direct
        ? "export {cleanLabel} from './crypto.js'; export {formatHubPairingUri} from './pairing.js';"
        : "export {connectHostToHub} from './hub-agent.js'; export {relayOrigin, formatHubPairingUri} from './pairing.js';",
      resolveDir: directory,
    },
    outfile: fileURLToPath(new URL('./' + connector + '/vendor/transport.js', import.meta.url)),
    bundle: true,
    external: ['ws'],
    platform: 'node',
    target: 'node22',
    format: 'esm',
  });
}
