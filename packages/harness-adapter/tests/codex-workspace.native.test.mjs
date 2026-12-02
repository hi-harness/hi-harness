import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { sendSyntheticResponse } from './responses-fixture.mjs';
import { Harness, CodexDriver } from './driver-fixture.mjs';

test(
  'project and thread protocol lifecycle preserves transcript and filesystem on project deletion',
  {
    skip: process.env.HH_NATIVE_CODEX_PROJECTS !== '1',
    timeout: 60000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-native-projects-'));
    const home = join(root, 'home'),
      cwd = join(root, 'work');
    await mkdir(home);
    await mkdir(cwd);
    await writeFile(join(cwd, 'keep.txt'), 'keep');
    const server = createServer(async (req, res) => {
      for await (const chunk of req) {
        /* drain synthetic request */
      }
      sendSyntheticResponse(
        res,
        {
          type: 'message',
          id: 'answer',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Synthetic answer', annotations: [] }],
        },
        randomUUID(),
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await writeFile(
      join(home, 'config.toml'),
      `model="fixture-model"
model_provider="fixture"
[model_providers.fixture]
name="synthetic"
base_url="http://127.0.0.1:${server.address().port}/v1"
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
`,
    );
    let harness;
    t.after(async () => {
      await harness?.dispose();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await rm(root, { recursive: true, force: true });
    });
    harness = new Harness(
      new CodexDriver({
        command: process.env.HH_CODEX_COMMAND ?? 'codex',
        commandArgs: ['--no-daemon'],
        cwd,
        env: { ...process.env, CODEX_HOME: home },
        preserveNativeSession: true,
      }),
    );
    const client = await harness.workspace();
    const operationId = randomUUID();
    const input = {
      name: 'Synthetic A',
      roots: [{ path: cwd }],
      idempotencyKey: operationId,
      metadata: { hhOperationId: operationId },
    };
    const a = await client.createProject(input);
    assert.equal((await client.createProject(input)).id, a.id);
    const secondOperationId = randomUUID();
    const b = await client.createProject({
      ...input,
      name: 'Synthetic B',
      idempotencyKey: secondOperationId,
      metadata: { hhOperationId: secondOperationId },
      threads: [],
    });
    await client.updateProject({ projectId: a.id, name: 'Renamed', roots: [{ path: cwd }] });
    assert.equal((await client.project(a.id)).name, 'Renamed');
    await client.moveProject(b.id, a.id);
    const first = await client.projects(undefined, 1);
    assert.equal(first.items[0].id, b.id);
    assert.equal((await client.projects(first.nextCursor, 1)).items[0].id, a.id);
    const thread = await client.createThread({
      cwd,
      projectId: a.id,
      runtimeWorkspaceRoots: [cwd],
    });
    const attached = await harness.continueConversation(thread.id);
    assert.equal(attached.nativeId, thread.id);
    assert.equal(
      (await harness.run(attached.id, 'Synthetic lifecycle verification')).status,
      'completed',
    );
    await harness.closeSession(attached.id);
    await client.renameThread(thread.id, 'Synthetic chat');
    await client.assignThread(thread.id, b.id);
    assert.equal((await client.thread(thread.id)).projectId, b.id);
    assert.equal((await client.threads({ projectId: b.id })).items[0].id, thread.id);
    await client.archiveThread(thread.id);
    assert.ok((await client.threads({ archived: true })).items.some((x) => x.id === thread.id));
    await client.unarchiveThread(thread.id);
    await client.deleteProject(b.id);
    assert.equal((await client.thread(thread.id)).projectId, null);
    assert.equal(await readFile(join(cwd, 'keep.txt'), 'utf8'), 'keep');
    await client.deleteThread(thread.id);
    assert.ok(!(await client.threads({})).items.some((x) => x.id === thread.id));
    await client.deleteProject(a.id);
  },
);
