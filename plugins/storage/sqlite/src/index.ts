import type { StoragePluginDefinition } from '@hh/plugin-sdk';
import { sqliteV2StorageFormat } from './v2/registration.js';

export const sqliteStoragePlugin = {
  manifest: {
    id: 'sqlite-storage',
    kind: 'storage',
    version: '1',
    contractVersion: 1,
    implementation: 'implemented',
    name: 'SQLite storage',
  },
  create: () => [sqliteV2StorageFormat],
} satisfies StoragePluginDefinition;
