import test from 'node:test';
import assert from 'node:assert/strict';
import { displayFields, activityTitle, activityPreview } from '../dist/activity.js';

test('unknown nested activities surface human text ahead of identifiers', () => {
  const value = {
    id: 'one',
    kind: 'test',
    metadata: { object: { items: [{ apiKey: 'sensitive', title: 'New release', version: 'v2' }] } },
  };
  assert.match(displayFields(value, 1), /title: New release$/);
  assert.doesNotMatch(displayFields(value), /sensitive/);
  assert.equal(activityTitle('EXAMPLE_ITEM_UPDATED', 'example'), 'Item updated');
});

test('an unfamiliar payload uses its descriptive title ahead of account URLs and internal IDs', () => {
  const preview = activityPreview('Item changed', {
    actor: { avatarUrl: 'https://example.org/a', name: 'someone' },
    display_title: 'A readable headline',
    name: 'Build',
    status: 'completed',
    id: '123',
  });
  assert.equal(preview.title, 'A readable headline');
  assert.match(preview.text, /Item changed/);
  assert.match(preview.text, /status: completed/);
  assert.doesNotMatch(preview.text, /avatar/);
});
