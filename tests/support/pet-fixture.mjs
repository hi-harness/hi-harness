import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { petContentDigest } from '../../packages/plugin-sdk/dist/index.js';

export async function petFixture(name = 'blue-cat') {
  const root = resolve('plugins/pets', name);
  const manifest = JSON.parse(await readFile(join(root, 'pet.json'), 'utf8'));
  const bytes = await readFile(join(root, manifest.pet.atlas));
  const files = [
    { path: manifest.pet.atlas, sha256: createHash('sha256').update(bytes).digest('hex') },
  ];
  const contentDigest = petContentDigest(manifest, files);
  return {
    entry: { manifest, assets: root, files, contentDigest },
    bytes,
    item: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      contentDigest,
      definition: manifest.pet,
      files,
      status: 'available',
    },
  };
}
export async function bundlePetFixture(directory, name = 'blue-cat') {
  const { entry, item } = await petFixture(name);
  await mkdir(dirname(join(directory, item.definition.atlas)), { recursive: true });
  await cp(join(entry.assets, item.definition.atlas), join(directory, item.definition.atlas));
  await writeFile(
    join(directory, 'pet.json'),
    JSON.stringify({ ...item, localization: entry.manifest.localization }),
  );
  return directory;
}
