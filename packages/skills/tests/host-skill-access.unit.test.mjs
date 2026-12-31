import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { disableSkills, enabledSkills, readSkillFile, searchEnabledSkills } from '../dist/index.js';

test('shared profile source wins and disabled metadata blocks absolute access', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pa = join(root, 'pa');
  const shared = join(root, 'shared');
  for (const [workspace, description] of [
    [pa, 'PA override'],
    [shared, 'private source'],
  ]) {
    await mkdir(join(workspace, 'skills', 'demo-chat'), { recursive: true });
    await writeFile(
      join(workspace, 'skills', 'demo-chat', 'SKILL.md'),
      `---\nname: demo-chat\ndescription: ${description}\n---\n`,
    );
  }
  assert.equal((await enabledSkills(pa, shared)).filter((s) => s.name === 'demo-chat').length, 1);
  assert.match(
    await readSkillFile(pa, 'demo-chat', 'SKILL.md', { additionalWorkspace: shared }),
    /private source/,
  );
  const results = await searchEnabledSkills(pa, 'PRIVate source', 0, shared);
  assert.deepEqual(
    results.items.map((item) => item.name),
    ['demo-chat'],
  );
  assert.equal((await searchEnabledSkills(pa, 'PA override', 0, shared)).total, 0);
  assert.equal((await searchEnabledSkills(pa, 'private source', 0)).total, 0);
  await disableSkills(pa, ['demo-chat']);
  assert.equal((await searchEnabledSkills(pa, 'demo-chat', 0, shared)).total, 0);
  await assert.rejects(
    readSkillFile(pa, join(shared, 'skills', 'demo-chat', 'SKILL.md'), 'SKILL.md', {
      additionalWorkspace: shared,
    }),
    /skill_not_found/,
  );
});
