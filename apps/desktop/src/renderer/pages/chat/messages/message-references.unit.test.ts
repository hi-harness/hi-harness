import assert from 'node:assert/strict';
import test from 'node:test';
import { messageReferences } from './message-references.js';
const reference = {
  id: 'a'.repeat(64),
  sourceId: 'codex:local',
  sourceLabel: 'Codex',
  title: '标题 · 细节',
  iconUrl: '/source-codex.png',
};
test('reference chips consume only their exact footer, preserve prose, and work without live sources', () => {
  const footer = '引用 Codex · 标题 · 细节';
  assert.deepEqual(messageReferences({ text: '问题\n' + footer, references: [reference] }, []), {
    text: '问题',
    references: [reference],
  });
  assert.equal(messageReferences({ text: footer, references: [reference] }, []).text, '');
  assert.equal(
    messageReferences({ text: footer + '\n正文', references: [reference] }, []).text,
    footer + '\n正文',
  );
  assert.deepEqual(messageReferences({ text: footer }, []), { text: footer, references: [] });
});
