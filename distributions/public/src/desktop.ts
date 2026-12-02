import { runDesktopHost } from '@hh/local-runtime-host';
import { pluginCatalog } from './index.js';
process.env['HH_PLUGIN_CATALOG'] = pluginCatalog;
runDesktopHost();
