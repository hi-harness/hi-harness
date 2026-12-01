import { gzipSync } from 'node:zlib';
import { writeFile } from 'node:fs/promises';

const response = await fetch('https://docs.composio.dev/data/toolkits.json');
if (!response.ok) throw new Error('Public catalog download failed');
const apps = (await response.json()).map(({ slug, name, logo, description, category }) => ({
  slug,
  name,
  logo,
  description,
  category,
}));
if (!apps.length || apps.some((a) => !a.slug || !a.name)) throw new Error('Invalid public catalog');
await writeFile(
  new URL('../catalog.json.gz', import.meta.url),
  gzipSync(JSON.stringify(apps), { level: 9 }),
);
