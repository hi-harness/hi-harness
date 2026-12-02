import { createHash } from 'node:crypto';
import { link, lstat, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

/** Share immutable desktop/Pet payloads without changing any runtime resource path. */
export async function dedupePackagedResources(resourcesDirectory) {
  const resources = await realpath(resourcesDirectory);
  const catalog = JSON.parse(
    await readFile(join(resources, 'app/dist/plugin-catalog.json'), 'utf8'),
  );
  const pet = catalog.plugins.find(
    (entry) => entry.manifest.kind === 'pet' && entry.manifest.id === catalog.desktop?.defaultPetId,
  );
  if (!pet) throw new Error('Missing packaged default Pet');
  const files = [];
  async function collect(path) {
    const target = await realpath(path);
    if (!target.startsWith(resources + sep))
      throw new Error('Packaged resource escapes application: ' + path);
    const stat = await lstat(target);
    if (stat.isDirectory()) {
      for (const entry of await readdir(target)) await collect(join(target, entry));
    } else if (stat.isFile()) files.push({ path: target, stat });
    else throw new Error('Expected a regular packaged resource: ' + path);
  }
  await collect(join(resources, 'web'));
  await collect(join(resources, 'companion/default-pet'));
  for (const file of pet.files)
    await collect(resolve(resources, 'app/dist', pet.assets, file.path));

  const originals = new Map();
  let linkedFiles = 0;
  let savedBytes = 0;
  for (const file of files) {
    const bytes = await readFile(file.path);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const { mode, uid, gid, size, dev, ino } = file.stat;
    const key = `${mode}:${uid}:${gid}:${size}:${digest}`;
    const original = originals.get(key);
    if (!original) {
      originals.set(key, file);
      continue;
    }
    if (dev === original.stat.dev && ino === original.stat.ino) continue;
    if (!bytes.equals(await readFile(original.path)))
      throw new Error('Packaged resource digest collision: ' + file.path);
    // Stage the link before replacing the duplicate; never mutate shared file contents.
    const temporary = file.path + '.hh-dedupe';
    await link(original.path, temporary);
    await rename(temporary, file.path);
    linkedFiles++;
    savedBytes += size;
  }
  return { linkedFiles, savedBytes };
}
