import assert from 'node:assert/strict';
import test from 'node:test';
import {
  requestSelfSettle,
  selfSettleApplies,
  selfSettleCollection,
} from '../dist/sidechat-self-settle.js';

test('a settle request applies only to the exact succeeded run of a finished conversation', () => {
  const record = { runId: 'run-1', requestedAt: '2026-12-30T00:00:00.000Z' };
  assert.equal(selfSettleApplies({ status: 'review' }, 'succeeded', 'run-1', record), true);
  assert.equal(selfSettleApplies({ status: 'done' }, 'succeeded', 'run-1', record), true);
  assert.equal(selfSettleApplies({ status: 'running' }, 'succeeded', 'run-1', record), false);
  assert.equal(selfSettleApplies({ status: 'attention' }, 'succeeded', 'run-1', record), false);
  assert.equal(selfSettleApplies({ status: 'review' }, 'failed', 'run-1', record), false);
  assert.equal(selfSettleApplies({ status: 'done' }, 'cancelled', 'run-1', record), false);
  assert.equal(selfSettleApplies({ status: 'review' }, 'succeeded', 'run-2', record), false);
  assert.equal(selfSettleApplies({ status: 'review' }, 'succeeded', 'run-1', undefined), false);
});

test('requestSelfSettle keeps one record per conversation and the latest request wins', async () => {
  const records = new Map();
  const state = {
    async get(collection, id) {
      assert.equal(collection, selfSettleCollection);
      return records.get(id);
    },
    async put(collection, id, value) {
      assert.equal(collection, selfSettleCollection);
      records.set(id, value);
    },
  };
  await requestSelfSettle(state, { conversationId: 'c1', runId: 'run-1' });
  assert.equal(records.get('c1').runId, 'run-1');
  assert.ok(records.get('c1').requestedAt);

  await requestSelfSettle(state, { conversationId: 'c1', runId: 'run-2' });
  assert.equal(records.size, 1);
  assert.equal(records.get('c1').runId, 'run-2');
});
