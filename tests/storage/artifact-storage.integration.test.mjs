import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

import { createArtifactToolService } from '../../packages/tools/dist/index.js';
import {
  artifactItems,
  previewArtifactFile,
} from '../../apps/runtime-service/dist/bootstrap/artifacts.js';

const alice = {
  scope: { tenantId: 'fixture', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const rows = (storage, context = alice) =>
  storage.transaction(context, async (tx) =>
    (await tx.list('conversation-artifacts', { limit: 200 })).items.map((row) => row.value),
  );

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-conversation-artifacts-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const conversations = createConversationService({
    previewArtifactFile,
    storage,
    runtimeProfileId: 'unused',
    authorizeDispatch: async () => undefined,
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await conversations.close();
    await storage.close();
  }
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  const conversation = await conversations.main(alice);
  return { root, storage, conversations, conversation, close };
}

test('artifact tool binds metadata to a trusted Run, atomically deduplicates calls and restores previews', async (t) => {
  const f = await fixture(t);
  const filename = join(f.root, 'report.md');
  await writeFile(filename, '# Report\n\nVerified result');
  const origin = {
    conversationId: f.conversation.conversationId,
    runId: 'run-1',
    artifactRoot: f.root,
  };
  const service = createArtifactToolService({
    present: (context, input, call) =>
      f.conversations.presentArtifacts(context, { artifacts: artifactItems(input) }, call),
  });
  const call = {
    name: 'present_artifacts',
    runId: 'sdk-session',
    callId: 'call-1',
    origin,
    input: {
      artifacts: [{ ref: filename, type: 'other', title: 'Report', description: 'Summary' }],
    },
  };
  const cursor = await f.conversations.syncCursor(alice);
  const [first, second] = await Promise.all([
    service.invoke(alice, call),
    service.invoke(alice, call),
  ]);
  assert.equal(first.isError, false);
  assert.deepEqual(first, second);
  assert.equal((await rows(f.storage)).length, 1);
  assert.notEqual(await f.conversations.syncCursor(alice), cursor);
  assert.equal(first.output.artifacts[0].type, 'doc');
  const id = first.output.artifacts[0].id;
  const other = await f.conversations.goal(alice, { goalId: 'other', title: 'Other' });
  await assert.rejects(
    f.conversations.previewArtifact(alice, other.conversationId, id),
    /not found/i,
  );
  const conflict = await service.invoke(alice, {
    ...call,
    input: { artifacts: [{ ...call.input.artifacts[0], title: 'Changed' }] },
  });
  assert.equal(conflict.output.error, 'conflict');
  assert.equal(
    (await service.invoke(alice, { ...call, origin: undefined })).output.error,
    'managed_run_required',
  );
  assert.equal(
    (await service.invoke(alice, { ...call, input: { ...call.input, conversationId: 'forged' } }))
      .output.error,
    'invalid_input',
  );
  await f.close();
  const storage = await openSqliteStorage({ dataRoot: f.root });
  const reopened = createConversationService({
    storage,
    runtimeProfileId: 'unused',
    authorizeDispatch: async () => {},
    previewArtifactFile,
  });
  try {
    assert.equal((await reopened.listArtifacts(alice, origin.conversationId))[0].id, id);
    const replay = await reopened.presentArtifacts(
      alice,
      { artifacts: artifactItems(call.input) },
      { origin, callId: call.callId },
    );
    assert.equal(replay[0].id, id);
    assert.equal(
      (await reopened.previewArtifact(alice, origin.conversationId, id)).kind,
      'markdown',
    );
  } finally {
    await reopened.close();
    await storage.close();
  }
});
