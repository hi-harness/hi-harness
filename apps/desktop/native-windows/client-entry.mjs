import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { accountPipe, takePipeKey, listenAccountPipe } from './account-pipe.mjs';

const [data, pipe, filename, fingerprint] = process.argv.slice(2);
const key = takePipeKey(pipe);
const bytes = await readFile(filename);
if (bytes.length > 65536 || createHash('sha256').update(bytes).digest('hex') !== fingerprint)
  throw new Error('connection_file_changed');
const connection = JSON.parse(bytes);
const url = new URL(connection.url);
if (
  url.origin !== connection.url ||
  (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) ||
  typeof connection.token !== 'string' ||
  connection.token.length < 16 ||
  /[\x00-\x1f\x7f]/.test(connection.token) ||
  (connection.agentId !== undefined &&
    (typeof connection.agentId !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,160}$/.test(connection.agentId))) ||
  (connection.connectionId !== undefined &&
    (typeof connection.connectionId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(connection.connectionId))) ||
  (connection.deviceId !== undefined &&
    (typeof connection.deviceId !== 'string' || !connection.deviceId)) ||
  (connection.connectionId === undefined) !== (connection.deviceId === undefined)
)
  throw new Error('invalid_runtime_connection');
const transport = accountPipe(connection, data, key, false);
process.stdin.once('end', () => transport.close());
process.stdin.resume();
await listenAccountPipe(transport, pipe);
