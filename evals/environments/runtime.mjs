import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';

export async function open(spec, { directory, signal, engineering }, runtimeConfigPath) {
  const token = randomUUID();
  const catalog = fileURLToPath(
    new URL('../../distributions/public/dist/plugin-catalog.json', import.meta.url),
  );
  const config = readConfig(
    { HH_API_TOKEN: token, HH_PORT: '0' },
    {
      version: 1,
      ...(runtimeConfigPath && { runtimeConfigPath }),
      logLevel: 'silent',
      pluginCatalog: catalog,
      ...(spec.memory && { memory: spec.memory }),
      storage: { dataRoot: join(directory, 'data') },
      agent: { config: { workspaceRoot: join(directory, 'agents') } },
    },
    { cwd: directory },
  );
  const service = await startRuntimeService(config);
  return { url: service.url, token, signal, engineering, close: () => service.stop() };
}
