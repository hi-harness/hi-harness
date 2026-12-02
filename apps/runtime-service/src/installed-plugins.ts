import { loadInstalledPlugins } from '@hh/plugin-sdk';

/** Deployment owns the data catalog; importing this module executes no plugin code. */
export function installedPlugins(filename?: string) {
  const catalog = filename ?? process.env['HH_PLUGIN_CATALOG'];
  if (!catalog)
    throw new Error(
      'plugin_catalog_required: start through a distribution or supply pluginCatalog',
    );
  return loadInstalledPlugins(catalog, (specifier) => import.meta.resolve(specifier));
}
