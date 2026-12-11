import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from '../distribution.mjs';
import { createDevPluginCatalog, parseLocalPluginArgs } from '../local-plugins.mjs';
import { root } from '../workspaces.mjs';

const { directories } = parseLocalPluginArgs([], process.env);
if (directories.length === 0) {
  console.error('local_dev_plugins_required');
  process.exit(1);
}

const [command, directory] = process.argv.slice(2);
if ((command === 'serve' || command === 'serve-setup') && directory) {
  process.env.HH_DEV_DATA_ROOT = join(directory, 'data');
  process.env.HH_DEV_CONNECTION_FILE = join(directory, 'data', 'desktop-connection.json');
}

const baseCatalog = join(distributionRoot, 'dist/plugin-catalog.json');
const { catalogPath, cleanup } = await createDevPluginCatalog(baseCatalog, directories);
process.on('exit', cleanup);
process.env.HH_PLUGIN_CATALOG = catalogPath;

const { runDesktopHost } = await import(
  pathToFileURL(join(root, 'distributions/local-host/dist/main.js')).href
);
runDesktopHost();
