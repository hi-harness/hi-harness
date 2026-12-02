import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configureLogging, createLogger } from '@hh/observability';
import { z } from 'zod';
import { startRuntimeService } from './bootstrap/application.js';
import { readConfigurationFile, resolveConfiguration } from './bootstrap/config.js';
import { loadEnvironment } from './bootstrap/environment.js';
import type { RuntimeServiceDependencies, RuntimeServiceHandle } from './api.js';
import { createManagedHarnesses, harnessKind } from './launch/managed-harnesses.js';
import { runtimeMemoryConfiguration } from './launch/memory-configuration.js';
import { startRuntimeMonitoring } from './launch/monitoring-client.js';
import {
  configurationRestartExitCode,
  embeddingRestartExitCode,
  databaseBusyExitCode,
  type RuntimeLaunchInput,
  type RuntimeReady,
} from './launch/control.js';

const log = createLogger('runtime-service');
const connectHarness = z.strictObject({
  id: z.string().uuid(),
  kind: harnessKind,
  token: z.string().min(1).max(4096),
  agentId: z.string().min(1).max(256),
});

async function main(
  dependencies: RuntimeServiceDependencies,
  accountEmbedding?: Parameters<typeof runtimeMemoryConfiguration>[2],
) {
  const supervised = process.argv[2] === '--supervised';
  if (supervised) {
    configureLogging({ sink: (line) => void process.stderr.write(line + '\n') });
    process.on('uncaughtExceptionMonitor', (error) =>
      log.error('runtime.uncaught_exception', { error }),
    );
  }
  let launch: RuntimeLaunchInput | undefined;
  let stopping = false;
  let service: RuntimeServiceHandle | undefined;
  let embedding: Awaited<ReturnType<typeof runtimeMemoryConfiguration>> | undefined;
  let harnesses: ReturnType<typeof createManagedHarnesses> | undefined;
  let monitoring: ReturnType<typeof startRuntimeMonitoring> | undefined;
  let closing: Promise<void> | undefined;
  let restartPending = false;
  const shutdown = (code = 0) => {
    stopping = true;
    if (!service) return;
    return (closing ??= (async () => {
      monitoring?.close();
      try {
        await service!.stop();
      } finally {
        harnesses?.close();
        await embedding?.close();
      }
      log.info('runtime_service.stopped');
      process.exitCode = code;
      if (
        !supervised &&
        process.platform !== 'win32' &&
        (code === embeddingRestartExitCode || code === configurationRestartExitCode)
      ) {
        const env = Object.fromEntries(
          Object.entries(process.env).filter(
            (pair): pair is [string, string] => pair[1] !== undefined,
          ),
        );
        process.execve?.(
          process.execPath,
          [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
          env,
        );
      }
      if (supervised) {
        await Promise.all(
          [process.stdout, process.stderr].map(
            (stream) => new Promise<void>((done) => stream.write('', () => done())),
          ),
        );
        // Avoid native addon finalizers aborting after the supervisor has drained the service.
        if (process.platform === 'darwin')
          process.execve?.(
            '/bin/sh',
            ['sh', '-c', 'exit "$1"', 'hh-runtime-exit', String(code)],
            {},
          );
        process.exit(code);
      }
    })());
  };
  const stop = () => {
    void shutdown()?.catch(() => {
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const disconnected = new AbortController();
  if (supervised) {
    if (!process.connected) throw new Error('runtime_supervisor_ipc_required');
    const input = once(process, 'message', { signal: disconnected.signal });
    process.once('disconnect', () => {
      disconnected.abort();
      stop();
    });
    process.stdin.once('end', () => {
      disconnected.abort();
      stop();
    });
    process.stdin.resume();
    const [message] = await input;
    if (message?.type !== 'hh.launch') throw new Error('runtime_launch_input_required');
    launch = message.input as RuntimeLaunchInput;
  } else {
    if (process.platform === 'win32' && process.send) {
      if (!process.connected) stop();
      else {
        process.once('disconnect', stop);
        process.channel?.unref();
      }
    }
    await loadEnvironment();
  }
  const env = launch?.env ?? process.env;
  const { file, directory } = launch ?? (await readConfigurationFile(env));
  const resources = launch?.resources ?? resolve(dirname(process.argv[1]!), '../..');
  async function restartWhenIdle(code: number, activation = true) {
    if (!service || restartPending) return;
    restartPending = true;
    try {
      while (!stopping) {
        if (
          activation &&
          code === embeddingRestartExitCode &&
          embedding?.localActivationStatus() !== 'ready'
        )
          return;
        if (await (service.tryPauseForRestart?.() ?? true)) {
          if (!stopping) await shutdown(code);
          return;
        }
        await delay(1000);
      }
    } finally {
      restartPending = false;
    }
  }
  try {
    // The same installation configuration selects providers regardless of who launched the CLI.
    if (file.startup?.manageEmbedding)
      embedding = await runtimeMemoryConfiguration(file.memory, directory, accountEmbedding, () => {
        void restartWhenIdle(embeddingRestartExitCode).catch(() =>
          log.warn('runtime.embedding_restart_failed'),
        );
      });
    const config = resolveConfiguration(
      embedding ? { ...file, memory: embedding.memory } : file,
      directory,
      env,
      { memoryEnvironment: launch?.memoryEnvironment ?? env },
    );
    harnesses = createManagedHarnesses(directory, resources);
    monitoring = supervised ? startRuntimeMonitoring() : undefined;
    service = await startRuntimeService(config, {
      ...(file.startup?.backgroundSubagentRecovery && { backgroundSubagentRecovery: true }),
      ...(file.startup?.ignoreUnknownIngestionChannels && { ignoreUnknownIngestionChannels: true }),
      ...dependencies,
      ...(monitoring ? { monitoring } : {}),
      ...(launch?.diagnostics
        ? { diagnostics: { ...dependencies.diagnostics, ...launch.diagnostics } }
        : {}),
      ...(embedding
        ? { embeddingTransport: embedding.transport, embeddingSettings: embedding.settings }
        : {}),
      ...(config.runtimeConfigPath && !dependencies.startLocalRuntimes
        ? { startLocalRuntimes: harnesses.restore }
        : {}),
    });
    if (stopping) {
      await shutdown();
      return;
    }
    if (supervised) {
      const ready: RuntimeReady = {
        url: service.url,
        dataRoot: config.storage.dataRoot,
        canRestart: Boolean(service.tryPauseForRestart),
      };
      process.on('message', (message: unknown) => {
        if (stopping || !message || typeof message !== 'object' || !('type' in message)) return;
        if (message.type === 'hh.restart' || message.type === 'hh.applyEmbedding') {
          void restartWhenIdle(
            message.type === 'hh.applyEmbedding'
              ? embeddingRestartExitCode
              : configurationRestartExitCode,
            false,
          ).catch(() => log.warn('runtime.restart_failed'));
          return;
        }
        if (message.type !== 'hh.connect' || !('request' in message)) return;
        const request = connectHarness.safeParse(message.request);
        if (!request.success) return;
        const { id, token, agentId, kind } = request.data;
        void (async () => {
          let result: { profileId: string } | { error: string };
          try {
            if (!harnesses || !service?.localRuntimes) throw new Error('harness_unavailable');
            result = {
              profileId: await harnesses.connect(service.localRuntimes, token, agentId, kind),
            };
          } catch (error) {
            result = {
              error:
                error instanceof Error && /^harness_[a-z0-9_]+$/.test(error.message)
                  ? error.message
                  : 'harness_connect_failed',
            };
          }
          if (process.connected) process.send?.({ type: 'hh.connected', id, result });
        })().catch(() => log.warn('runtime.connect_failed'));
      });
      process.send?.({ type: 'hh.ready', ready });
    }
    log.info('runtime_service.started', { url: service.url });
    if (config.runtimeConfigPath)
      void embedding
        ?.startInitialDownload()
        .catch(() => log.warn('runtime.embedding_download_failed'));
  } catch (error) {
    monitoring?.close();
    harnesses?.close();
    await embedding?.close();
    await service?.stop();
    throw error;
  }
}

export function runRuntimeService(
  dependencies: RuntimeServiceDependencies = {},
  accountEmbedding?: Parameters<typeof runtimeMemoryConfiguration>[2],
) {
  void main(dependencies, accountEmbedding).catch((error: unknown) => {
    const busy = error instanceof Error && error.message === 'storage_in_use';
    // Parsing errors, provider errors and arbitrary file paths can contain secrets.
    const reason =
      error instanceof Error &&
      /^(?:[a-z][a-z0-9_]{1,90}|Invalid hh\.json at [a-zA-Z0-9_.]+: [a-zA-Z0-9 (),–-]+)$/.test(
        error.message,
      )
        ? error.message
        : 'runtime_start_failed';
    log.error('runtime_service.start_failed', { reason });
    process.exitCode = busy ? databaseBusyExitCode : 1;
    if (process.connected) process.disconnect?.();
    if (process.argv[2] === '--supervised') process.stdin.destroy();
  });
}
