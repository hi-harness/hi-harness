import assert from 'node:assert/strict';
import test from 'node:test';
import { Composio } from '@composio/core';
import { normalizeTriggerPayload, triggerIdentity } from '../dist/payload.js';
import { trigger } from './realtime-fixture.mjs';

test('the installed SDK normalizes V3, V2, and V1 before legacy fallback', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '0.31.0' }));
  const sdk = new Composio({ apiKey: 'fixture', allowTracking: false, logLevel: 'silent' });
  const expected = {
    id: 'one',
    triggerSlug: 'EXAMPLE_UPDATE',
    connectedAccountId: 'ca',
    userId: 'hh-test',
    payload: { title: 'Event' },
  };
  const timestamp = '2026-01-01T00:00:00Z';
  for (const raw of [
    {
      id: 'event',
      timestamp,
      type: 'composio.trigger.message',
      metadata: {
        log_id: 'log',
        trigger_slug: 'EXAMPLE_UPDATE',
        trigger_id: 'one',
        connected_account_id: 'ca',
        auth_config_id: 'ac',
        user_id: 'hh-test',
      },
      data: expected.payload,
    },
    {
      type: 'example_update',
      timestamp,
      log_id: 'log',
      data: {
        trigger_id: 'uuid',
        trigger_nano_id: 'one',
        connection_id: 'uuid',
        connection_nano_id: 'ca',
        user_id: 'hh-test',
        ...expected.payload,
      },
    },
    trigger(),
  ])
    assert.deepEqual(await normalizeTriggerPayload(sdk, raw), expected);
  const v1 = {
    trigger_id: 'one',
    trigger_name: 'EXAMPLE_UPDATE',
    connection_id: 'ca',
    log_id: 'log',
    payload: expected.payload,
  };
  assert.deepEqual(await normalizeTriggerPayload(sdk, v1), { ...expected, userId: '' });
  for (const raw of [
    null,
    'bad',
    {},
    { ...trigger(), appName: undefined },
    { ...trigger(), payload: undefined },
  ])
    assert.equal(await normalizeTriggerPayload(sdk, raw), null);
  assert.deepEqual(
    triggerIdentity({
      id: 'evt_1',
      timestamp,
      type: 'composio.connected_account.expired',
      metadata: {},
      data: {},
    }),
    { id: 'evt_1', userId: '', account: '' },
  );
});
