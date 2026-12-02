import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  builtinSkillsRoot,
  useBuiltinSkillsRoot,
  skillSummaries,
  enabledSkills,
  readSkillFile,
  deleteSkill,
  setSkillEnabled,
} from '../dist/index.js';

test('a distribution owns synced skills, including existing directories and preferences', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-synced-source-'));
  t.after(async () => {
    useBuiltinSkillsRoot(builtinSkillsRoot);
    await rm(workspace, { recursive: true, force: true });
  });
  const name = '工作 Skill_A';
  const directory = 'installed-catalog';
  const root = join(workspace, directory, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'SKILL.md'), '---\nname: local-name\ndescription: Example\n---\nbody');
  const options = { source: 'example', includeDisabled: true };
  assert.ok(!(await skillSummaries(workspace)).some((s) => s.name === name));
  await assert.rejects(readSkillFile(workspace, name, 'SKILL.md', options), /skill_not_found/);
  await assert.rejects(deleteSkill(workspace, name, 'example'), /skill_not_found/);
  assert.ok(!(await enabledSkills(workspace)).some((item) => item.name === name));
  const source = {
    id: 'example',
    directory,
    manifestFile: 'catalog.json',
    displayNames: async () => new Map([[name, 'Display']]),
  };
  useBuiltinSkillsRoot(builtinSkillsRoot, source);
  assert.equal(
    (await skillSummaries(workspace)).find((s) => s.name === name)?.displayName,
    'Display',
  );
  assert.match(await readSkillFile(workspace, name, 'SKILL.md', options), /body/);
  await setSkillEnabled(workspace, name, false);
  assert.ok(!(await enabledSkills(workspace)).some((s) => s.name === name));
  await setSkillEnabled(workspace, name, true);
  assert.equal((await enabledSkills(workspace)).find((s) => s.name === name)?.source, source.id);
  useBuiltinSkillsRoot(builtinSkillsRoot);
  assert.ok(!(await enabledSkills(workspace)).some((s) => s.name === name));
  useBuiltinSkillsRoot(builtinSkillsRoot, source);
  assert.match(await readSkillFile(workspace, name, 'SKILL.md', options), /body/);
  await setSkillEnabled(workspace, name, false);
  assert.ok(!(await enabledSkills(workspace)).some((item) => item.name === name));
  assert.equal(
    (await skillSummaries(workspace)).find((item) => item.name === name)?.enabled,
    false,
  );
  await deleteSkill(workspace, name, source.id);
  assert.ok(!(await skillSummaries(workspace)).some((s) => s.name === name));
});
