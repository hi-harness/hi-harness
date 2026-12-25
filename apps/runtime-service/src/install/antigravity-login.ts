import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import type { AntigravityLoginResult } from '@hi-harness/contracts';
import { localHarnessEnvironment } from '../launch/environment.js';
import { shellArgument } from './environment.js';

type Entry = { command: string; args: string[] };
type State = AntigravityLoginResult['state'];

export function loginCommand(entry: Entry) {
  const executable = [entry.command, ...entry.args].map(shellArgument).join(' ');
  return (process.platform === 'win32' ? '& ' : '') + executable + ' acp --login';
}

function invoke(entry: Entry, env: NodeJS.ProcessEnv, signal: AbortSignal, check: boolean) {
  return new Promise<State>((resolve) => {
    const child = execFile(
      entry.command,
      [...entry.args, 'login', ...(check ? ['--status'] : [])],
      {
        env,
        cwd: homedir(),
        signal,
        timeout: check ? 15000 : 180000,
        killSignal: 'SIGKILL',
        maxBuffer: 65536,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        // Never return account details, OAuth URLs or process diagnostics to the renderer.
        if (!error) return resolve('signedIn');
        if (!check) return resolve('failed');
        const output = (stdout + '\n' + stderr).trim();
        // Match a complete CLI diagnostic. Proxies may also report "Authentication Required".
        const diagnostic = output.replace(/^Error: /i, '');
        if (
          error.code === 1 &&
          !error.killed &&
          (/^not (?:signed|logged) in(?:; run '[^'\r\n]+ login' to sign in)?[.]?$/i.test(
            diagnostic,
          ) ||
            /^(?:(?:access |refresh )?token|credentials?|session) (?:has |have )?expired[.]?$/i.test(
              diagnostic,
            ) ||
            /^(?:unauthenticated|authentication required|invalid_grant)$/i.test(diagnostic))
        )
          return resolve('required');
        resolve('unverified');
      },
    );
    child.stdin?.end();
  });
}

export function createAntigravityLogin(
  discover: () => Promise<Entry | undefined>,
  interactive: boolean,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let checking: Promise<AntigravityLoginResult> | undefined;
  let signingIn: Promise<AntigravityLoginResult> | undefined;

  async function execute(action: 'check' | 'login'): Promise<AntigravityLoginResult> {
    if (signal.aborted) return { state: 'unverified' };
    const entry = await discover();
    if (signal.aborted || !entry) return { state: 'unverified' };
    const env = await localHarnessEnvironment();
    const run = (check: boolean) =>
      signal.aborted ? 'unverified' : invoke(entry, env, signal, check);
    // A stale card must not start a new browser flow after the user signed in elsewhere.
    const state = await run(true);
    if (action === 'check' || state !== 'required') return { state };
    if ((await run(false)) === 'failed') return { state: 'failed' };
    return { state: await run(true) };
  }

  return {
    interactive,
    run(action: 'check' | 'login') {
      if (signal.aborted) return Promise.resolve<AntigravityLoginResult>({ state: 'unverified' });
      if (signingIn) return signingIn;
      if (action === 'check') {
        checking ??= execute('check').finally(() => {
          checking = undefined;
        });
        return checking;
      }
      if (!interactive) return Promise.resolve<AntigravityLoginResult>({ state: 'manual' });
      // Serialize across windows. A check alone cannot satisfy a request to sign in.
      const previous = checking;
      signingIn = (async () => {
        const result = await previous;
        if (result && result.state !== 'required') return result;
        return execute('login');
      })().finally(() => {
        signingIn = undefined;
      });
      return signingIn;
    },
    async dispose() {
      controller.abort();
      await (signingIn ?? checking);
    },
  };
}
