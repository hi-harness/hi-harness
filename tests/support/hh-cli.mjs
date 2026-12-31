import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../../packages/client-sdk/dist/cli.js', import.meta.url));
const execute = promisify(execFile);

export async function hh(url, token, args, { agentId = 'default', input } = {}) {
  const result = execute(process.execPath, [cli, ...args], {
    env: { ...process.env, HH_URL: url, HH_API_TOKEN: token, HH_AGENT_ID: agentId },
    timeout: 20_000,
  });
  result.child.stdin.end(input);
  const { stdout } = await result;
  return JSON.parse(stdout);
}
