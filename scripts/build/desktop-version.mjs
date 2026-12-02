import { readFileSync } from 'node:fs';

import { join } from 'node:path';
import { desktopConfigRoot } from '../dev/distribution.mjs';

export const desktopVersion = JSON.parse(
  readFileSync(join(desktopConfigRoot, 'desktop-release.json'), 'utf8'),
).version;
