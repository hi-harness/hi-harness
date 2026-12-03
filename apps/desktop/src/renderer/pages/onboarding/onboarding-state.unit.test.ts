import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountSessionView } from '@hh/contracts';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
const session = (accountId: string, agentId: string, tenantId = 'local') =>
  ({ account: { accountId, tenantId }, agent: { agentId } }) as AccountSessionView;
test('onboarding progress is isolated by tenant, account and PA; existing users are not enrolled', () => {
  const values = new Map<string, string>();
  const store = { getItem: (key: string) => values.get(key) ?? null };
  const key = onboardingKey(session('alice', 'first'));
  assert.equal(readOnboarding(store, key), undefined);
  values.set(key, 'agent');
  assert.equal(readOnboarding(store, key), 'agent');
  for (const other of [
    session('bob', 'first'),
    session('alice', 'second'),
    session('alice', 'first', 'other'),
  ])
    assert.equal(readOnboarding(store, onboardingKey(other)), undefined);
  values.set(key, 'guide');
  assert.equal(readOnboarding(store, key), 'guide');
  values.set(key, 'dismissed');
  assert.equal(readOnboarding(store, key), 'dismissed');
});
test('invalid stored UI state is not interpreted as completion or new authorization', () => {
  for (const value of ['', 'connected', '{"goal":true}', 'approved', 'null'])
    assert.equal(readOnboarding({ getItem: () => value }, 'key'), undefined);
});
