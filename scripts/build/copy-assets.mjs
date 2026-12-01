import { access, cp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { root } from '../dev/workspaces.mjs';

const directory = path.join(root, 'packages/prompts');
const { promptManifest } = await import('../../packages/prompts/dist/manifest.js');
for (const prompt of promptManifest) {
  const template = path.resolve(directory, prompt.templatePath);
  if (!template.startsWith(path.join(directory, 'templates') + path.sep)) {
    throw new Error(`Prompt template escapes templates/: ${prompt.id}`);
  }
  await access(template);
}
await rm(path.join(directory, 'dist/templates'), { recursive: true, force: true });
await cp(path.join(directory, 'templates'), path.join(directory, 'dist/templates'), {
  recursive: true,
});
console.info(`Prompt assets copied: ${promptManifest.length} draft templates`);

await import('./plugin-catalog.mjs');

await import('./memory-tokenizer.mjs');

const desktopHost = path.join(root, 'apps/desktop/dist/host');
// Incremental tsc builds keep output for sources moved out of the desktop package.
const hostSources = new Set(await readdir(path.join(root, 'apps/desktop/src/host')));
for (const entry of await readdir(desktopHost)) {
  const source = entry.replace(/(?:\.d\.ts|\.js)(?:\.map)?$/, '.ts');
  if (source !== entry && !hostSources.has(source)) await rm(path.join(desktopHost, entry));
}
const { memoryModelManifest } = await import('./memory-model.mjs');
await Promise.all([
  cp(
    path.join(root, 'config/desktop-embedding-windows.json'),
    path.join(desktopHost, 'embedding-windows.json'),
  ),
  cp(
    path.join(root, 'config/desktop-embedding-runtime.json'),
    path.join(desktopHost, 'embedding-runtime.json'),
  ),
  cp(
    new URL('./assets/gte-model-notice.txt', import.meta.url),
    path.join(desktopHost, 'embedding-model-notice.txt'),
  ),
  writeFile(
    path.join(desktopHost, 'embedding-model.json'),
    JSON.stringify(memoryModelManifest, null, 2) + '\n',
  ),
]);
