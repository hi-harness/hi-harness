import { fileURLToPath } from 'node:url';
export const pluginCatalog = fileURLToPath(new URL('./plugin-catalog.json', import.meta.url));
