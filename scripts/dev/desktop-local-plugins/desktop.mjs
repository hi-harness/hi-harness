import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from '../distribution.mjs';
import { parseLocalPluginArgs } from '../local-plugins.mjs';
import { root } from '../workspaces.mjs';

const { directories } = parseLocalPluginArgs([], process.env);
if (directories.length === 0) {
  console.error('local_dev_plugins_required');
  process.exit(1);
}

process.env.HH_PLUGIN_CATALOG = join(distributionRoot, 'dist/plugin-catalog.json');

const { runDesktopHost } = await import(
  pathToFileURL(join(root, 'distributions/local-host/dist/main.js')).href
);
runDesktopHost();
