import { readFile, writeFile } from 'node:fs/promises';
import { createSecureHost } from '../packages/secure-transport/dist/index.js';

// The published package only sees an opaque Runtime transport. Use an in-process peer for wire tests.
export function transportFixture(dir, handlers = {}) {
  let peer;
  return {
    async open() {
      peer = await createSecureHost({
        storage: {
          async read(name) {
            try {
              return await readFile(dir + '/' + name, 'utf8');
            } catch (e) {
              if (e.code !== 'ENOENT') throw e;
              return null;
            }
          },
          writePrivate(name, data) {
            return writeFile(dir + '/' + name, data, { mode: 0o600 });
          },
        },
        dispatchRpc(input) {
          return handlers.request(input.method, input.path, input.body, input);
        },
        openUpstreamSync(input) {
          return handlers.openSync(input);
        },
      });
      return peer;
    },
    createPairInvite(input) {
      return peer.createPairInvite(input);
    },
  };
}
