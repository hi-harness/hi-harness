import { rm } from 'node:fs/promises';
import path from 'node:path';
import { findWorkspaces, root } from '../dev/workspaces.mjs';

for (const { directory } of await findWorkspaces()) {
  await rm(path.join(root, directory, 'dist'), { recursive: true, force: true });
}
