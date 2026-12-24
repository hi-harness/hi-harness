import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

test('permissionsProfile preserves per-session permission overrides and configured approvalPolicy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-codex-permissions-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const capture = join(root, 'threads.jsonl');
  const command = join(root, 'codex.mjs');
  await writeFile(
    command,
    `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
let count = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ id: message.id, result });
  if (message.method === 'initialize') reply({ userAgent: 'codex_cli_rs/0.166.0' });
  else if (message.method === 'thread/start') {
    appendFileSync(${JSON.stringify(capture)}, JSON.stringify(message.params) + '\\n');
    reply({ thread: { id: 'thread-' + ++count } });
  } else if (message.method === 'thread/unsubscribe') reply({});
});
`,
  );

  async function startSessions(driverOptions, modes) {
    const harness = new Harness(
      new CodexDriver({
        command: process.execPath,
        commandArgs: [command],
        cwd: root,
        timeoutMs: 2000,
        ...driverOptions,
      }),
    );
    try {
      for (const permission of modes) {
        await harness.createConversation(permission === undefined ? {} : { permission });
      }
    } finally {
      await harness.dispose();
    }
  }

  await startSessions({ permissionsProfile: 'hh-custom-profile' }, [
    undefined,
    'ask',
    'auto',
    'full',
  ]);
  await startSessions({ permissionsProfile: 'hh-eval-trial', approvalPolicy: 'never' }, [
    undefined,
    'ask',
  ]);

  const recorded = (await readFile(capture, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => {
      const { permissions, sandbox, approvalPolicy, approvalsReviewer } = JSON.parse(line);
      return { permissions, sandbox, approvalPolicy, approvalsReviewer };
    });

  assert.deepEqual(recorded, [
    {
      permissions: 'hh-custom-profile',
      sandbox: undefined,
      approvalPolicy: 'on-request',
      approvalsReviewer: undefined,
    },
    {
      permissions: 'hh-custom-profile',
      sandbox: undefined,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    },
    {
      permissions: 'hh-custom-profile',
      sandbox: undefined,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
    },
    {
      permissions: 'hh-custom-profile',
      sandbox: undefined,
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
    },
    {
      permissions: 'hh-eval-trial',
      sandbox: undefined,
      approvalPolicy: 'never',
      approvalsReviewer: undefined,
    },
    {
      permissions: 'hh-eval-trial',
      sandbox: undefined,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    },
  ]);
});
