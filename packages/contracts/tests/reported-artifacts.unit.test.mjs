import { SaveConversationArtifactsInputSchema } from '../dist/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const artifact = { type: 'document', title: 'Report', path: 'reports/today.md' };
const accepts = (payload) => SaveConversationArtifactsInputSchema.safeParse(payload).success;

test('reporters can describe paths, links and applications in one ordered batch', () => {
  const payload = {
    sessionId: 'native',
    artifacts: [
      artifact,
      { type: 'link', title: 'Source', url: 'https://example.test' },
      { type: 'app', title: 'Tool', appCode: 'demo' },
    ],
  };
  assert.deepEqual(SaveConversationArtifactsInputSchema.parse(payload), payload);
});
test('reporters cannot assign a stored id, run, account or server creation time', () => {
  for (const key of ['id', 'runId', 'accountId', 'createdAt']) {
    assert.equal(accepts({ artifacts: [{ ...artifact, [key]: 'forged' }] }), false, key);
  }
});
test('one artifact with no usable locator invalidates the batch', () => {
  assert.equal(accepts({ artifacts: [artifact, { ...artifact, path: ' ', url: '' }] }), false);
});
