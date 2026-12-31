import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { invalidateSkillCache, searchEnabledSkills } from '@hi-harness/skills';
import { compileConversationContext } from '../dist/index.js';

test('a compact skill list leaves the user request intact and tracks changes outside the preview', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-index-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const context = {
    scope: { tenantId: 'local', accountId: 'a', agentId: 'default' },
    principalId: 'owner',
    requestId: 'r',
    traceId: 't',
  };
  const createdAt = '2026-11-01T00:00:00Z';
  const trigger = {
    messageId: 'm1',
    conversationId: 'main',
    seq: 1,
    role: 'user',
    text: 'Read my launch checklist',
    createdAt,
  };
  const compile = (previous) =>
    compileConversationContext(context, {
      conversation: {
        accountId: 'a',
        agentId: 'default',
        conversationId: 'main',
        purpose: 'main',
        title: 'Main',
        createdAt,
      },
      trigger,
      messages: [trigger],
      agentDefinition: { scope: context.scope, name: 'Hi', workspace },
      ...(previous && {
        previousContextSnapshot: previous.contextSnapshot,
        continuationOnly: true,
      }),
    });
  const add = async (name, description, body = '') => {
    const directory = join(workspace, 'skills', name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    );
  };
  await add('checklist', 'Read a checklist');
  const small = await compile();
  assert.match(small.instruction, /- checklist: Read a checklist \(version [a-f0-9]{12}\)/);
  await add('large-guide', 'a'.repeat(238) + '🚀'.repeat(10000) + ' distant marker');
  await invalidateSkillCache(workspace);
  const large = await compile();
  const list = large.contextSnapshot['可用技能'];
  assert.ok(list.length <= 12000 && list.isWellFormed());
  assert.match(list, /Compact catalog/);
  assert.match(list, /skills_search/);
  assert.doesNotMatch(list, /distant marker/);
  assert.match(large.continuation, /Read my launch checklist/);
  assert.equal(
    (await searchEnabledSkills(workspace, 'distant marker', 0)).items[0].name,
    'large-guide',
  );

  for (let i = 0; i < 150; i++)
    await add('sample-' + String(i).padStart(3, '0') + '-'.repeat(48), 'Sample');
  await add('zzz-late', 'Late arrival');
  await invalidateSkillCache(workspace);
  const many = await compile();
  assert.ok(many.contextSnapshot['可用技能'].length <= 12000);
  assert.doesNotMatch(many.contextSnapshot['可用技能'], /zzz-late/);
  assert.doesNotMatch((await compile(many)).continuation, /Compact catalog/);
  await add('zzz-late', 'Late arrival', 'Changed instructions');
  await invalidateSkillCache(workspace);
  const changed = await compile(many);
  assert.notEqual(changed.contextSnapshot['可用技能'], many.contextSnapshot['可用技能']);
  assert.match(changed.continuation, /Compact catalog/);
});
