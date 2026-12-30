import { fileURLToPath } from 'node:url';
export const pluginCatalog = fileURLToPath(new URL('./plugin-catalog.json', import.meta.url));

/** The distribution owns the same service bindings for standalone and development launches. */
export async function launchRuntime(
  start: typeof import('@hi-harness/runtime-service/main').runRuntimeService,
  catalog = pluginCatalog,
) {
  const { configureBrowserPlugin, localBrowser } = await import('./browser-connection.js');
  process.env['HH_PLUGIN_CATALOG'] = catalog;
  start({ configurePlugin: configureBrowserPlugin, localBrowser });
}
