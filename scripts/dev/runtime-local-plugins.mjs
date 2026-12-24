import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from './distribution.mjs';
import { createDevPluginCatalog, parseLocalPluginArgs } from './local-plugins.mjs';

export async function launchWithLocalPlugins({ pluginCatalog, launchRuntime }, directories, start) {
  if (typeof launchRuntime !== 'function' || !pluginCatalog)
    throw new Error(
      'The selected distribution must export launchRuntime and pluginCatalog to support --local-plugin.',
    );
  const { installedPlugins } = await import('@hi-harness/runtime-service/launch-control');
  const { catalogPath, plugins, catalogTrials, cleanup } = await createDevPluginCatalog(
    pluginCatalog,
    directories,
  );
  process.once('exit', cleanup);
  const dispose = () => {
    process.off('exit', cleanup);
    cleanup();
  };
  try {
    const installed = await installedPlugins(catalogPath);
    await launchRuntime((dependencies = {}, accountEmbedding) => {
      start(
        {
          ...dependencies,
          installedPlugins: dependencies.installedPlugins ?? installed,
          plugins: [...(dependencies.plugins ?? []), ...plugins],
          configurePlugin(registration, ...args) {
            const developmentTrial = catalogTrials.get(registration.definition.manifest.id);
            if (developmentTrial) return { ...registration, developmentTrial };
            return dependencies.configurePlugin
              ? dependencies.configurePlugin(registration, ...args)
              : registration;
          },
        },
        accountEmbedding,
      );
    }, catalogPath);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function main(directories) {
  if (!directories.length) throw new Error('local_dev_plugins_required');
  const distribution = await import(pathToFileURL(join(distributionRoot, 'dist/index.js')).href);
  const { runRuntimeService } = await import('@hi-harness/runtime-service/main');
  await launchWithLocalPlugins(distribution, directories, runRuntimeService);
}

if (import.meta.main) {
  const { directories } = parseLocalPluginArgs(process.argv.slice(2), process.env);
  delete process.env.HH_DEV_TRIAL_SOURCES;
  await main(directories);
}
