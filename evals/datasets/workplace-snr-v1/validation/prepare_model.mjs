import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { prepareMemoryModel } from '../../../../scripts/build/memory-model.mjs';

// Keep the pilot pin separate from the current desktop model.
const manifest = JSON.parse(readFileSync(new URL('memory-model.json', import.meta.url), 'utf8'));
await prepareMemoryModel(resolve(process.env.GTE), { manifest });
