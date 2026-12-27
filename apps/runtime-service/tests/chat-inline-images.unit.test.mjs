import { createChatInlineImages } from '../dist/bootstrap/conversations/chat-inline-images.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const owner = {
  scope: { tenantId: 'default', accountId: 'local-user', agentId: 'default' },
  principalId: 'local-user',
  requestId: 'test',
  traceId: 'test',
};

function source(text, { root, purpose = 'main' } = {}) {
  return {
    text,
    conversation: { conversationId: 'c1', purpose },
    session: { kind: 'codex', profileId: 'codex', nativeSessionId: 'thread' },
    ...(root && { root }),
  };
}

function preview(text, authorization, options) {
  const files = createChatInlineImages(
    async () => source(text, options),
    async () => authorization,
  );
  return files.previewMessageFile(owner, 'c1', 'm1', 0);
}

test('chat file previews resolve PA workspace files from Main Chat', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-chat-preview-pa-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  const main = join(workspace, 'main');
  await mkdir(main, { recursive: true });
  await writeFile(join(workspace, 'AGENT.md'), '# Agent');
  await writeFile(join(workspace, 'USER.md'), '# User');
  const authorization = { root: main, workspace };

  assert.deepEqual(await preview('[Agent](../AGENT.md)', authorization, { root: main }), {
    kind: 'markdown',
    content: '# Agent',
  });
  assert.deepEqual(
    await preview(`[User](<${join(workspace, 'USER.md')}>)`, authorization, { root: main }),
    { kind: 'markdown', content: '# User' },
  );
  assert.equal(
    (await preview('[Outside](../outside.md)', authorization, { root: main })).kind,
    'unavailable',
  );
});

test('chat file previews allow owned Goal workspaces and reject unowned or symlinked ones', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-chat-preview-goal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = join(directory, 'workspace', 'main');
  const goals = join(directory, 'goals');
  const owned = join(goals, 'goal-owned');
  const foreign = join(goals, 'goal-foreign');
  await mkdir(main, { recursive: true });
  await mkdir(owned, { recursive: true });
  await mkdir(foreign, { recursive: true });
  await writeFile(join(owned, 'brief.md'), '# Owned brief');
  await writeFile(join(foreign, 'secret.md'), '# Foreign secret');
  await symlink(join(foreign, 'secret.md'), join(owned, 'peek.md'));
  await symlink(
    foreign,
    join(goals, 'goal-linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const authorization = {
    root: main,
    goals: { root: goals, isOwned: async (goalId) => goalId === 'goal-owned' },
  };

  assert.deepEqual(
    await preview(`[Brief](<${join(owned, 'brief.md')}>)`, authorization, { root: main }),
    { kind: 'markdown', content: '# Owned brief' },
  );
  for (const path of [
    join(foreign, 'secret.md'),
    join(owned, 'peek.md'),
    join(goals, 'goal-linked', 'secret.md'),
  ]) {
    const result = await preview(`[Blocked](<${path}>)`, authorization, { root: main });
    assert.equal(result.kind, 'unavailable', path);
    assert.doesNotMatch(JSON.stringify(result), /Foreign secret/);
  }
});

test('chat file previews allow authorized Sidechat workspaces', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-chat-preview-sidechat-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = join(directory, 'workspace', 'main');
  const sidechat = join(directory, 'runtime-workspace');
  await mkdir(main, { recursive: true });
  await mkdir(sidechat, { recursive: true });
  await writeFile(join(sidechat, 'report.md'), '# Sidechat report');
  const authorization = { root: main, sidechatRoots: [sidechat] };

  assert.deepEqual(
    await preview(`[Report](<${join(sidechat, 'report.md')}>)`, authorization, { root: main }),
    { kind: 'markdown', content: '# Sidechat report' },
  );
  assert.equal(
    (await preview(`[Outside](<${join(directory, 'outside.md')}>)`, authorization, { root: main }))
      .kind,
    'unavailable',
  );
});

test('chat file previews still refuse history conversations without a verified root', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-chat-preview-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'AGENT.md'), '# Agent');

  const result = await preview(
    `[Agent](<${join(workspace, 'AGENT.md')}>)`,
    { workspace },
    { purpose: 'history' },
  );
  assert.equal(result.kind, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /# Agent/);
});
