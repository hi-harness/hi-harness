import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from './distribution.mjs';
import { createDevPluginCatalog, parseLocalPluginArgs } from './local-plugins.mjs';

const { directories } = parseLocalPluginArgs(process.argv.slice(2), process.env);
if (directories.length === 0) {
  console.error('local_dev_plugins_required');
  process.exit(1);
}

const baseCatalog = join(distributionRoot, 'dist/plugin-catalog.json');
const { catalogPath, plugins, catalogTrials, cleanup } = await createDevPluginCatalog(
  baseCatalog,
  directories,
);
process.on('exit', cleanup);
process.env.HH_PLUGIN_CATALOG = catalogPath;

const { runRuntimeService } = await import('@hi-harness/runtime-service/main');
const { configureBrowserPlugin, localBrowser } = await import(
  pathToFileURL(join(distributionRoot, 'dist/browser-connection.js')).href
);

const { installedPlugins } = await import('@hi-harness/runtime-service/launch-control');
runRuntimeService({
  installedPlugins: await installedPlugins(catalogPath),
  plugins,
  configurePlugin(registration, ...args) {
    const developmentTrial = catalogTrials.get(registration.definition.manifest.id);
    return developmentTrial
      ? { ...registration, developmentTrial }
      : configureBrowserPlugin(registration, ...args);
  },
  localBrowser,
});
