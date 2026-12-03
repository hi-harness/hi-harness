import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  storageConfig,
  storageFields,
} from '../../apps/desktop/dist/renderer/pages/settings/storage/storage-schema.js';

test('the managed empty schema submits empty config and unsupported root schemas are hidden', () => {
  const fields = storageFields({ type: 'object', additionalProperties: false });
  assert.deepEqual(fields, []);
  assert.deepEqual(storageConfig(fields, new FormData()), {});
  assert.equal(storageFields({ type: 'string' }), undefined);
});

test('only plugin-declared fields are sent with their form types preserved', () => {
  const fields = storageFields({
    type: 'object',
    properties: {
      count: { type: 'integer', title: 'Count' },
      enabled: { type: 'boolean' },
      mode: { type: 'string', enum: ['first', 'second'] },
      secret: { type: 'string', writeOnly: true },
      options: { type: 'object' },
      optional: { type: 'string' },
    },
    required: ['count', 'enabled', 'secret'],
  });
  assert.deepEqual(
    fields.find(({ key }) => key === 'secret'),
    {
      key: 'secret',
      label: 'secret',
      required: true,
      type: 'password',
    },
  );
  const form = new FormData();
  form.set('count', '0');
  form.set('enabled', 'false');
  form.set('secret', 'secret-value');
  form.set('mode', 'first');
  form.set('options', '{"nested": true}');
  form.set('arbitraryPath', '/external-directory');
  assert.deepEqual(storageConfig(fields, form), {
    count: 0,
    enabled: false,
    secret: 'secret-value',
    mode: 'first',
    options: { nested: true },
  });
  form.set('mode', 'invalid');
  assert.throws(() => storageConfig(fields, form), /invalid_request/);
  form.delete('secret');
  assert.throws(() => storageConfig(fields, form), /invalid_request/);
});
