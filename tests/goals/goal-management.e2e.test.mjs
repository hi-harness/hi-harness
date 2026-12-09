import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a signed-in user creates a Goal and sees it on their Goal board', async (t) => {
  const { startRuntimeService, readConfig } = await import(
    '../../apps/runtime-service/dist/index.js'
  );
  const dir = await mkdtemp(join(tmpdir(), 'hh-unconfigured-goals-'));
  const token = 'desktop-only-service-fixture-token';
  const service = await startRuntimeService(
    readConfig({
      HH_DATA_DIR: dir,
      HH_PORT: '0',
      HH_ACCOUNTS_JSON: JSON.stringify([{ tenantId: 'default', accountId: 'user', token }]),
    }),
  );
  t.after(async () => {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function request(path, body) {
    const response = await fetch(service.url + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const goal = await request('/v1/goals', {
    title: 'Human goal',
    description: 'No model or agent tools',
  });
  const board = await request('/v1/goals');
  const saved = board.items.find((item) => item.goalId === goal.goalId);
  assert.equal(saved?.title, 'Human goal');
  assert.equal(saved.description, 'No model or agent tools');

  const path = '/v1/goals/' + goal.goalId + '/edit-draft';
  const english = await request(path + '?locale=en');
  const chinese = await request(path + '?locale=zh-CN');
  assert.match(english.text, /^I’d like to update the goal “Human goal”\./);
  assert.ok(english.text.includes('Goal ID: ' + goal.goalId));
  assert.ok(english.text.includes('Current scope: No model or agent tools'));
  assert.deepEqual(chinese, await request(path));
  assert.match(chinese.text, /Human goal/);
  assert.match(chinese.text, /[一-鿿]/u);
});
