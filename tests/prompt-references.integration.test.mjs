import assert from 'node:assert/strict';
import test from 'node:test';
import { createPromptService } from '../packages/prompts/dist/index.js';
import { readSkillFile } from '../packages/skills/dist/index.js';
import { testDirectory } from './support/test-directory.mjs';

const prompts = createPromptService();
const render = async (id, version, variables = {}) =>
  (await prompts.render({ id, version, variables })).text;

test('Main and Goal can resolve numbered sections in their own prompt', async () => {
  const shared = await render('conversation.system', '1.26.0');
  const tools = await render('runtime.goals', '1.22.4');
  for (const [role, version] of [
    ['main', '1.23.0'],
    ['goal', '1.22.0'],
  ]) {
    const rules = await render(`conversation.${role}-rules`, version);
    const text = [shared, tools, rules].join('\n');
    const sections = new Set(Array.from(text.matchAll(/^#{1,6} (\d+(?:\.\d+)*)\s/gm), (m) => m[1]));
    for (const [, number] of text.matchAll(/§(\d+(?:\.\d+)*)/g)) {
      assert.ok(sections.has(number), `${role} references missing section ${number}`);
    }
  }
});

test('the English instructions point to the intended sections of the installed hh-goal skill', async () => {
  const workspace = await testDirectory('hh-prompt-sections-');
  const instructions = [
    await render('conversation.system', '1.26.0'),
    await render('schedule.goal-review.en', '1.1.0', {
      goalId: 'goal',
      conversationId: 'session',
      workspace,
    }),
  ].join('\n');
  const headings = {
    'task-confirmation': '在原任务上等待确认',
    'new-personal-todos': '发现新的本人待办',
    'task-deduplication': '克制地建 Task',
    'daily-review': '每日复盘',
  };
  const links = [...instructions.matchAll(/section `([\w-]+)` in hh-goal\/([\w/-]+\.md)/g)];
  assert.deepEqual(links.map(([, id]) => id).sort(), Object.keys(headings).sort());
  for (const [, id, path] of links) {
    const content = await readSkillFile(workspace, 'hh-goal', path);
    const match = content.match(new RegExp(`<a id="${id}"></a>\\s*#{2,3} ([^\\n]+)`));
    assert.equal(match?.[1], headings[id], `${path} section ${id}`);
  }
  const [, number, path] = instructions.match(/section (\d+\.\d+) of hh-goal\/([\w/-]+\.md)/);
  const quality = await readSkillFile(workspace, 'hh-goal', path);
  assert.ok(quality.split('\n').includes(`## ${number} 负责会话如何处理巡检结果`));
});
