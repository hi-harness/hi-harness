import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { en } from '../../apps/desktop/dist/renderer/i18n/locale-messages.js';

test('the website demo uses the English desktop destination and retains its Chinese label', async () => {
  const navigation = JSON.parse(
    await readFile(new URL('../../website/demo.json', import.meta.url)),
  );
  assert.equal(navigation.chat.en, en['desktop.chat.mainChat']);
  assert.equal(navigation.chat.zh, '主对话');
});
