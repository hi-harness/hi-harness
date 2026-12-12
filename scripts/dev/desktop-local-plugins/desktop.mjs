import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from '../distribution.mjs';
import { parseLocalPluginArgs } from '../local-plugins.mjs';

const { directories } = parseLocalPluginArgs([], process.env);
if (directories.length === 0) {
  console.error('local_dev_plugins_required');
  process.exit(1);
}

// Keep the distribution's desktop setup. The supervisor starts our sibling runtime.js.
process.env.HH_DEV_TRIAL_SOURCES = JSON.stringify(directories);
delete process.env.HH_DEV_LOCAL_PLUGINS;
await import(pathToFileURL(join(distributionRoot, 'dist/desktop.js')).href);
