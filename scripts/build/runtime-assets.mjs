import { access, cp, mkdir, rm, writeFile } from 'node:fs/promises';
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

await import('./memory-tokenizer.mjs');
const serviceAssets = path.join(root, 'apps/runtime-service/dist/launch');
await mkdir(serviceAssets, { recursive: true });
const { memoryModelManifest } = await import('./memory-model.mjs');
await Promise.all([
  cp(
    path.join(root, 'config/desktop-embedding-windows.json'),
    path.join(serviceAssets, 'embedding-windows.json'),
  ),
  cp(
    path.join(root, 'config/desktop-embedding-runtime.json'),
    path.join(serviceAssets, 'embedding-runtime.json'),
  ),
  cp(
    new URL('./assets/gte-model-notice.txt', import.meta.url),
    path.join(serviceAssets, 'embedding-model-notice.txt'),
  ),
  writeFile(
    path.join(serviceAssets, 'embedding-model.json'),
    JSON.stringify(memoryModelManifest, null, 2) + '\n',
  ),
]);
