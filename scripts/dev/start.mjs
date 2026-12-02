import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { distributionRoot } from './distribution.mjs';
import { prepareLocalConfig } from './local-config.mjs';
await prepareLocalConfig();
await import(pathToFileURL(join(distributionRoot, 'dist/runtime.js')).href);
