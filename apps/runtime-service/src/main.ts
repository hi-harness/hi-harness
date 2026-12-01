import { startRuntimeService } from './bootstrap/application.js';
import { loadConfig } from './bootstrap/config.js';
import { createLogger } from '@hh/observability';
import { loadEnvironment } from './bootstrap/environment.js';
import type { RuntimeServiceDependencies } from './api.js';
const log = createLogger('runtime-service');

async function main(dependencies: RuntimeServiceDependencies): Promise<void> {
  await loadEnvironment();
  const service = await startRuntimeService(await loadConfig(process.env), dependencies);
  log.info('runtime_service.started', { url: service.url });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    service.stop().then(
      () => log.info('runtime_service.stopped', { signal }),
      (error: unknown) => {
        log.error('runtime_service.stop_failed', { message: errorMessage(error) });
        process.exitCode = 1;
      },
    );
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
  if (process.platform === 'win32' && process.send) {
    if (!process.connected) stop('disconnect');
    else {
      process.once('disconnect', () => stop('disconnect'));
      process.channel?.unref();
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown service error';
}

export function runRuntimeService(dependencies: RuntimeServiceDependencies = {}) {
  void main(dependencies).catch((error: unknown) => {
    log.error('runtime_service.start_failed', { message: errorMessage(error) });
    process.exitCode = 1;
  });
}
