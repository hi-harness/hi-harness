import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexWorkspaceProtocol } from '../dist/adapters/codex-workspace.js';
import { NativeRpcError } from '../dist/adapters/rpc.js';

const creation = {
  name: 'Analysis',
  roots: [{ path: '/workspace' }],
  idempotencyKey: 'operation-1',
  receiptMetadataKey: 'operation',
  metadata: { operation: 'operation-1' },
};
const project = {
  id: 'project',
  name: creation.name,
  roots: creation.roots,
  metadata: creation.metadata,
};

function workspace(request) {
  return codexWorkspaceProtocol({ onExit() {}, request }, Promise.resolve());
}

test('a lost project write reads later pages to find its unique operation receipt', async () => {
  const calls = [];
  const client = workspace(async (method, params) => {
    calls.push(method);
    if (method === 'project/create') throw Error('connection timed out');
    assert.equal(method, 'project/list');
    if (!params.cursor)
      return { data: [{ ...project, id: 'older', metadata: {} }], nextCursor: 'more' };
    assert.equal(params.cursor, 'more');
    return { data: [project] };
  });
  assert.equal((await client.createProject(creation)).id, project.id);
  assert.deepEqual(calls, ['project/create', 'project/list', 'project/list']);
});

test('multiple matching project receipts leave the write unknown', async () => {
  const calls = [];
  const client = workspace(async (method) => {
    calls.push(method);
    if (method === 'project/create') throw Error('missing reply');
    return { data: [project, { ...project, id: 'another-project' }] };
  });
  await assert.rejects(client.createProject(creation), { code: 'unknown' });
  assert.deepEqual(calls, ['project/create', 'project/list']);
});

test('project names and unrelated metadata cannot identify a lost write', async () => {
  const calls = [];
  const client = workspace(async (method) => {
    calls.push(method);
    throw Error('missing reply');
  });
  const { receiptMetadataKey, ...withoutReceipt } = creation;
  await assert.rejects(client.createProject(withoutReceipt), { code: 'unknown' });
  assert.deepEqual(calls, ['project/create']);
});

test('an active native writer returns busy before attempting reconciliation', async () => {
  const calls = [];
  const client = workspace(async (method) => {
    calls.push(method);
    throw new NativeRpcError(-32000, 'active_writer');
  });
  await assert.rejects(client.archiveThread('thread'), { code: 'busy' });
  assert.deepEqual(calls, ['thread/archive']);
});

test('lost thread creation cannot start a second native session', async () => {
  const calls = [];
  const client = workspace(async (method) => {
    calls.push(method);
    throw Error('missing reply');
  });
  await assert.rejects(client.createThread({ cwd: '/workspace', projectId: null }), {
    code: 'unknown',
  });
  assert.deepEqual(calls, ['thread/start']);
});
