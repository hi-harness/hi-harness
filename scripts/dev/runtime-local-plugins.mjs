import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from './distribution.mjs';
import { createDevPluginCatalog, parseLocalPluginArgs } from './local-plugins.mjs';
import { root } from './workspaces.mjs';

const { directories } = parseLocalPluginArgs(process.argv.slice(2), process.env);
if (directories.length === 0) {
  console.error('local_dev_plugins_required');
  process.exit(1);
}

const baseCatalog = join(distributionRoot, 'dist/plugin-catalog.json');
const { catalogPath, cleanup } = await createDevPluginCatalog(baseCatalog, directories);
process.on('exit', cleanup);
process.env.HH_PLUGIN_CATALOG = catalogPath;

const { runRuntimeService } = await import(
  pathToFileURL(join(root, 'apps/runtime-service/dist/main.js')).href
);
const { configureBrowserPlugin, localBrowser } = await import(
  pathToFileURL(join(distributionRoot, 'dist/browser-connection.js')).href
);

runRuntimeService({
  configurePlugin: configureBrowserPlugin,
  localBrowser,
});
