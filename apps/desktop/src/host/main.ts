import { homedir } from 'node:os';
import { join } from 'node:path';
import { sendMonitoring, startRuntimeMonitoring } from './monitoring-client.js';
import { breadcrumbBatchSchema } from './breadcrumbs.js';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createRuntimeSecretStore, readLocalCodexLogin } from '@hh/credentials';
import { isLocalExecutableFile, readLocalConfigText, writePrivateTextFile } from '@hh/fs';
import { configureLogging, createLogger } from '@hh/observability';
import {
  readConfig,
  startRuntimeService,
  type RuntimeServiceDependencies,
} from '@hh/runtime-service';
import {
  decisionSecretKey,
  prepareDesktop,
  readDesktopSettings,
  saveCodexIsolation,
  saveDesktopSettings,
  queueCodexAccountChange,
  saveDetectedCodex,
  writeLaunchConfiguration,
} from './settings.js';
import { writeDesktopBundle } from './bundle.js';
import {
  codexRestartExitCode,
  databaseBusyExitCode,
  embeddingRestartExitCode,
  superviseRuntime,
} from './supervisor.js';
import { createDesktopHarnesses, harnessKind } from './harnesses.js';
import { findHarnessTool } from './harness-tools.js';
import {
  codexCliStatus,
  codexHelperFailures,
  findWindowsCodex,
  isUsableCodex,
  codexLoginStatus,
  prepareDistributedCodex,
  resolveBundledCodex,
  devCodexCliStatus,
  updateDevCodexCli,
  updateCodexCli,
} from './codex-cli.js';
import { codexArchiveIds, hideOldCodexThreads, restoreOldCodexThreads } from './codex-archive.js';
import { selectedMemoryEnvironment } from './memory-environment.js';
import { desktopMemoryConfiguration } from './memory-configuration.js';

let monitoring: ReturnType<typeof startRuntimeMonitoring> | undefined;
configureLogging({
  sink: (line) => {
    process.stderr.write(line + '\n');
  },
});
const log = createLogger('desktop-host');
process.on('uncaughtExceptionMonitor', (error) =>
  log.error('runtime.uncaught_exception', { error }),
);
const applyCodexCommand = z.strictObject({
  kind: z.literal('apply_codex_cli'),
  repair: z.boolean().optional(),
});
const devCodexProfile = z.strictObject({
  profileFile: z.string().min(1),
  managedRoot: z.string().min(1),
});
const connectHarness = z.strictObject({
  id: z.string().uuid(),
  kind: harnessKind,
  token: z.string().min(1).max(4096),
  agentId: z.string().min(1).max(256),
});

async function input(): Promise<unknown> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('desktop_input_too_large');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('desktop_input_invalid');
  }
}

async function main(
  dependencies: RuntimeServiceDependencies,
  distributableHeaders: readonly string[],
  monitoringWorker: import('./supervisor.js').DesktopMonitorWorker | undefined,
  startupPhase: (phase: string) => void,
  enableCodexDistribution = false,
  accountEmbedding?: Parameters<typeof desktopMemoryConfiguration>[2],
) {
  const [command, directory, resources, nonce, port] = process.argv.slice(2);
  if (!directory || !resources) throw new Error('desktop_host_arguments_required');
  if (command === 'serve' || command === 'serve-setup') {
    process.exitCode = await superviseRuntime(
      [process.argv[1]!, command + '-worker', ...process.argv.slice(3)],
      monitoringWorker,
    );
    return;
  }
  const secrets = createRuntimeSecretStore(join(directory, 'auth/model-tokens.json'));
  if (command === 'prepare') {
    process.stdout.write(JSON.stringify(await prepareDesktop(directory, resources)) + '\n');
  } else if (command === 'configure-codex' || command === 'select-codex-cli') {
    const path = await input();
    const selected = command === 'select-codex-cli';
    if (
      selected &&
      process.platform === 'win32' &&
      (typeof path !== 'string' ||
        !path.toLowerCase().endsWith('.exe') ||
        !(await isLocalExecutableFile(path)) ||
        !(await isUsableCodex(path)))
    )
      throw new Error('desktop_codex_unusable');
    await saveDetectedCodex(directory, resources, path, selected);
    process.stdout.write('{}\n');
  } else if (command === 'configure' || command === 'set-codex-isolation') {
    const value = await input();
    const settings =
      command === 'configure'
        ? await saveDesktopSettings(directory, value, secrets)
        : await saveCodexIsolation(directory, z.boolean().parse(value));
    let codexRestore;
    if (settings.isolatedCodexHome === false) {
      try {
        codexRestore = await restoreOldCodexThreads(directory, settings.codexPath);
      } catch {
        // Settings are already saved. Leave the archive ledger available for reconciliation.
        codexRestore = { remaining: null };
      }
    }
    process.stdout.write(JSON.stringify({ ...settings, codexRestore }) + '\n');
  } else if (command === 'codex-archive-preview' || command === 'codex-archive-confirm') {
    const settings = await prepareDesktop(directory, resources);
    if (!settings.isolatedCodexHome) throw new Error('desktop_codex_isolation_required');
    const ids =
      command === 'codex-archive-confirm' ? codexArchiveIds.parse(await input()) : undefined;
    const result = await hideOldCodexThreads(directory, settings.codexPath, ids);
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (command === 'queue-codex-account') {
    await queueCodexAccountChange(directory, await input());
    process.stdout.write('{}\n');
  } else if (command === 'codex-auth-status') {
    const local = await readLocalCodexLogin();
    process.stdout.write(JSON.stringify({ localAccountKey: local?.accountKey }) + '\n');
  } else if (command === 'detect-harnesses') {
    const [openclaw, opencode] = await Promise.all([
      findHarnessTool(directory, 'openclaw'),
      findHarnessTool(directory, 'opencode'),
    ]);
    process.stdout.write(
      JSON.stringify({ openclaw: Boolean(openclaw), opencode: Boolean(opencode) }) + '\n',
    );
  } else if (command === 'codex-cli-bootstrap') {
    const candidates = z.array(z.string().max(4096)).parse(await input());
    const path = enableCodexDistribution
      ? await prepareDistributedCodex(directory, resources, candidates, (progress) =>
          process.stdout.write(JSON.stringify(progress) + '\n'),
        )
      : null;
    process.stdout.write(JSON.stringify({ path }) + '\n');
  } else if (command === 'dev-codex-cli-status') {
    const value = z.union([z.string().min(1), devCodexProfile]).parse(await input());
    const { profileFile, managedRoot } =
      typeof value === 'string' ? { profileFile: value, managedRoot: undefined } : value;
    process.stdout.write(
      JSON.stringify(await devCodexCliStatus(directory, profileFile, managedRoot)) + '\n',
    );
  } else if (command === 'dev-codex-cli-update') {
    const { profileFile, managedRoot, version } = devCodexProfile
      .extend({ version: z.string().max(29).nullable() })
      .parse(await input());
    const result = await updateDevCodexCli(
      directory,
      profileFile,
      managedRoot,
      version,
      (progress) => process.stdout.write(JSON.stringify(progress) + '\n'),
    );
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (command === 'codex-cli-login-status') {
    const { path, isolated } = z
      .strictObject({
        path: z.string().max(4096),
        isolated: z.boolean(),
      })
      .parse(await input());
    const status = await codexLoginStatus(
      path,
      isolated ? join(directory, 'codex-home') : undefined,
    );
    process.stdout.write(JSON.stringify(status) + '\n');
  } else if (command === 'codex-cli-status') {
    const runningPath = z
      .string()
      .max(4096)
      .parse(await input());
    process.stdout.write(JSON.stringify(await codexCliStatus(directory, runningPath)) + '\n');
  } else if (command === 'codex-cli-helpers') {
    const path = z
      .string()
      .max(4096)
      .parse(await input());
    process.stdout.write(JSON.stringify(await codexHelperFailures(path)) + '\n');
  } else if (command === 'codex-cli-update' || command === 'codex-cli-repair') {
    const value = await input();
    const repair = command === 'codex-cli-repair';
    const options = repair
      ? z
          .strictObject({ setup: z.boolean(), localCandidates: z.array(z.string().max(4096)) })
          .parse(value)
      : undefined;
    const report = (progress: unknown) => {
      process.stdout.write(JSON.stringify(progress) + '\n');
    };
    // The Windows settings button also serves as the first install for download-mode bundles.
    const firstInstall =
      process.platform === 'win32' &&
      enableCodexDistribution &&
      options &&
      !options.setup &&
      !(await readDesktopSettings(directory)).codexPath;
    const distributed = firstInstall
      ? await prepareDistributedCodex(directory, resources, options.localCandidates, report)
      : null;
    const path =
      distributed ??
      (await updateCodexCli(
        directory,
        resources,
        repair ? null : z.string().max(29).parse(value),
        report,
        options,
      ));
    process.stdout.write(JSON.stringify({ path }) + '\n');
  } else if (command === 'bundle') {
    await writeDesktopBundle(directory, resources, distributableHeaders);
    process.stdout.write('{}\n');
  } else if (command === 'serve-worker' || command === 'serve-setup-worker') {
    const setup = command === 'serve-setup-worker';
    startupPhase('worker_entry');
    monitoring = startRuntimeMonitoring();
    if (!nonce || !/^[a-zA-Z0-9-]{1,100}$/.test(nonce)) throw new Error('desktop_nonce_required');
    startupPhase('launch_configuration');
    const bundledPath =
      enableCodexDistribution && !setup
        ? await resolveBundledCodex(directory, resources)
        : undefined;
    const { ingestion, runtimeConfigured, codexPath } = await writeLaunchConfiguration(
      directory,
      resources,
      setup,
      bundledPath ??
        process.env['HH_DESKTOP_DETECTED_CODEX'] ??
        (process.platform === 'win32' ? findWindowsCodex : undefined),
    );
    // The embedded ChatGPT CLI can hang on background memory requests while the
    // standalone CLI remains healthy. Keep the selected runtime path unchanged;
    // use the standalone binary only for the independent memory worker.
    const memoryCodexPath = codexPath?.includes('/ChatGPT.app/')
      ? join(homedir(), '.local/bin/codex')
      : codexPath;
    if (memoryCodexPath && (await isLocalExecutableFile(memoryCodexPath)))
      process.env.HH_MEMORY_CODEX_COMMAND = memoryCodexPath;
    else delete process.env.HH_MEMORY_CODEX_COMMAND;
    startupPhase('config_validation');
    const configFile = join(directory, 'hh.json');
    // No repository .env, inherited HH_CONFIG, API tokens, or developer data are loaded.
    const env: Record<string, string> = { HH_CONFIG: configFile };
    if (port !== undefined) env['HH_PORT'] = port;
    for (const name of [
      'HH_MEMORY_SWEEP_SECONDS',
      'HH_MEMORY_IDLE_SECONDS',
      'HH_MEMORY_EVENT_SECONDS',
    ]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const hh = JSON.parse((await readLocalConfigText(configFile))!);
    const selected = { ...hh };
    const warnings: string[] = [];
    if (!runtimeConfigured) {
      selected.decision = { enabled: false };
      if (!setup) warnings.push('runtime_profile_missing');
    }
    if (!setup && selected.decision?.enabled && selected.decision.tokenEnv) {
      const token = await secrets.read(decisionSecretKey(directory));
      if (token === null) {
        selected.decision = { enabled: false };
        warnings.push('decision_token_missing');
      } else env[hh.decision.tokenEnv] = token;
    }
    if (setup) {
      delete selected.runtimeConfigPath;
      selected.decision = { enabled: false };
    }
    let stopping = false;
    let applyingSettings = false;
    let activatingLocalEmbedding = false;
    let service: Awaited<ReturnType<typeof startRuntimeService>> | undefined;
    const embedding = await desktopMemoryConfiguration(
      hh.memory,
      directory,
      accountEmbedding,
      setup ? undefined : scheduleLocalEmbeddingActivation,
    );
    selected.memory = embedding.memory;
    const config = readConfig(env, selected, {
      cwd: directory,
      memoryEnvironment: selectedMemoryEnvironment(selected.memory, process.env),
    });
    if (process.platform === 'win32') {
      const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
      await writePrivateTextFile(
        join(config.agent.baseDirectory, '.runtime/desktop-environment.json'),
        JSON.stringify({ systemLanguage: locale, timeZone, operatingSystem: 'Windows' }),
      ).catch(() => log.warn('desktop.device_environment_unavailable'));
    }
    const harnesses = createDesktopHarnesses(directory, resources);
    for (const reason of warnings) log.warn('desktop.feature_unavailable', { reason });
    const finishShutdown = async (running: NonNullable<typeof service>, exitCode = 0) => {
      try {
        await Promise.all([running.stop(), embedding.close()]);
        log.info('runtime.stopped');
      } catch (error) {
        log.warn('runtime.shutdown_incomplete', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      }
      // The native launcher drains a pipe into the rotating log. Flush queued writes before exit.
      await Promise.all([
        new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
        new Promise<void>((resolve) => process.stderr.write('', () => resolve())),
      ]);
      if (process.platform === 'darwin' && process.execve) {
        // Replacing the process image avoids C++ addon finalizers aborting during exit().
        // Services and SQLite are already stopped, and the supervisor still receives the exact exit code.
        process.execve(
          '/bin/sh',
          ['sh', '-c', 'exit "$1"', 'hh-runtime-exit', String(exitCode)],
          {},
        );
      }
      process.exit(exitCode);
    };
    function scheduleLocalEmbeddingActivation() {
      const running = service;
      if (!running || activatingLocalEmbedding) return;
      activatingLocalEmbedding = true;
      void (async () => {
        while (!stopping && embedding.localActivationStatus() !== 'superseded') {
          if (
            !applyingSettings &&
            embedding.localActivationStatus() === 'ready' &&
            (await (running.tryPauseForRestart?.() ?? true))
          ) {
            if (!stopping) {
              stopping = true;
              monitoring?.close();
              await finishShutdown(running, embeddingRestartExitCode);
            }
            return;
          }
          await delay(1000);
        }
      })()
        .catch(() => log.warn('runtime.local_embedding_background_activation_failed'))
        .finally(() => {
          activatingLocalEmbedding = false;
        });
    }
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      monitoring?.close();
      if (service) await finishShutdown(service);
    };
    // Register before boot: quitting during startup must not leave an orphan service.
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    // Swift holds this pipe open. An app crash also releases the owned Runtime.
    process.stdin.once('end', () => void shutdown());
    process.stdin.resume();
    try {
      startupPhase('service_start');
      service = await startRuntimeService(config, {
        ...dependencies,
        ignoreUnknownIngestionChannels: true,
        deferEventQueueIndexes: true,
        embeddingTransport: embedding.transport,
        desktopEmbeddingSettings: embedding.settings,
        monitoring,
        ...(!setup ? { desktopDefaultCodex: true, startLocalRuntimes: harnesses.restore } : {}),
        diagnostics: {
          ...dependencies.diagnostics,
          logPath: join(directory, 'runtime.log'),
          build: JSON.parse(
            (await readLocalConfigText(join(resources, 'build-info.json'), { optional: true })) ??
              'null',
          ),
        },
      });
      if (stopping) {
        await finishShutdown(service);
        return;
      }
      startupPhase('publish_connection');
      // 旧报告只允许迁移到曾由本机安装版持有的服务，会话凭据另由原生壳提供。
      if (process.connected) {
        process.send?.(
          { type: 'hh.monitoring', message: { kind: 'diagnostic_service', url: service.url } },
          () => {},
        );
      }
      // Native account credentials are scoped to the service URL. Pin the first free port
      // so closing/reopening the application does not lose the selected login and Agent.
      if (config.gateway.port === 0) {
        hh.gateway = { ...hh.gateway, port: Number(new URL(service.url).port) };
        await writePrivateTextFile(configFile, JSON.stringify(hh, null, 2) + '\n');
      }
      const connection = JSON.parse(
        (await readLocalConfigText(join(config.storage.dataRoot, 'desktop-connection.json')))!,
      );
      const source = ingestion['macos'] as Record<string, unknown> | undefined;
      const collector = join(directory, 'collector');
      const commands = createInterface({ input: process.stdin });
      const restartWhenIdle = async (exitCode: number) => {
        const running = service;
        if (!running?.tryPauseForRestart || applyingSettings) return;
        applyingSettings = true;
        try {
          while (!stopping) {
            if (await running.tryPauseForRestart()) {
              if (!stopping) {
                stopping = true;
                monitoring?.close();
                await finishShutdown(running, exitCode);
              }
              return;
            }
            await delay(1000);
          }
        } finally {
          applyingSettings = false;
        }
      };
      commands.on('line', (line) => {
        if (stopping || line.length > 8192) return;
        void (async () => {
          const value: unknown = JSON.parse(line);
          if (line === '{"kind":"apply_embedding_settings"}') {
            await restartWhenIdle(embeddingRestartExitCode);
            return;
          }
          const apply = applyCodexCommand.safeParse(value);
          if (apply.success) {
            if (apply.data.repair || (await readDesktopSettings(directory)).codexPath !== codexPath)
              await restartWhenIdle(codexRestartExitCode);
            return;
          }
          const breadcrumbs = breadcrumbBatchSchema.safeParse(value);
          if (breadcrumbs.success) {
            sendMonitoring(breadcrumbs.data);
            return;
          }
          const incident = z
            .object({
              kind: z.literal('native_incident'),
              code: z.string().max(100),
              message: z.string().max(1000),
              stack: z.string().max(4000).optional(),
            })
            .safeParse(value);
          if (incident.success) {
            sendMonitoring(incident.data);
            return;
          }
          const request = connectHarness.safeParse(value);
          if (!request.success) return;
          const { id, kind, token, agentId } = request.data;
          let reply: { profileId: string } | { error: string };
          try {
            if (!service?.localRuntimes) throw new Error('harness_unavailable');
            reply = {
              profileId: await harnesses.connect(service.localRuntimes, token, agentId, kind),
            };
          } catch (error) {
            const code =
              error instanceof Error && /^harness_[a-z0-9_]+$/.test(error.message)
                ? error.message
                : 'harness_connect_failed';
            reply = { error: code };
            log.warn('harness.connect_failed', { kind, code, attemptId: id });
          }
          await writePrivateTextFile(
            join(collector, 'harness-' + id + '.json'),
            JSON.stringify(reply),
          );
        })().catch(() => log.warn('harness.command_failed'));
      });
      // Clear a previous orderly-exit request only after we own the new service.
      await writePrivateTextFile(join(collector, 'control'), '');
      await writePrivateTextFile(
        join(directory, 'desktop-ready.json'),
        JSON.stringify({
          nonce,
          workerPid: process.pid,
          codexPath,
          canApplyCodex: Boolean(service.tryPauseForRestart),
          warnings,
          config: {
            ...connection,
            ...(process.platform !== 'win32'
              ? {
                  ...source,
                  queuePath: join(collector, 'queue.sqlite'),
                  statusPath: join(collector, 'status.json'),
                  controlPath: join(collector, 'control'),
                }
              : {}),
          },
        }),
      );
      startupPhase('desktop_connection_ready');
      log.info('runtime.ready', { url: service.url });
      if (!setup)
        void embedding
          .startInitialDownload()
          .catch(() => log.warn('runtime.local_embedding_background_activation_failed'));
    } catch (error) {
      stopping = true;
      await service?.stop();
      throw error;
    }
  } else throw new Error('desktop_host_unknown_command');
}

function startupError(error: unknown, stage: string) {
  const file =
    error instanceof Error && error.message === 'invalid_runtime_configuration'
      ? 'runtime-profiles.json'
      : error instanceof Error && error.message === 'desktop_settings_invalid'
        ? 'desktop-settings.json'
        : undefined;
  for (
    let cause = error, depth = 0;
    cause instanceof Error && depth < 4;
    cause = cause.cause, depth++
  ) {
    if (cause instanceof z.ZodError) {
      return {
        code: 'schema_validation_failed',
        file,
        issues: cause.issues.slice(0, 8).map((issue) => ({
          path: issue.path
            .slice(0, 8)
            .map((part, index) =>
              typeof part === 'number'
                ? part
                : typeof part === 'string' &&
                    /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(part) &&
                    !['goals', 'headers'].includes(String(issue.path[index - 1]))
                  ? part
                  : '*',
            ),
          code: issue.code,
          ...(issue.code === 'invalid_type' ? { expected: issue.expected } : {}),
        })),
        issueCount: cause.issues.length,
      };
    }
    if (
      stage === 'config_validation' &&
      /^Invalid hh\.json at [\w.\[\]-]{1,150}: [\w (),–-]{1,120}$/.test(cause.message)
    )
      return {
        code: 'schema_validation_failed',
        message: cause.message.replace(
          /(plugins\.|pluginDefaults\.|models\.providers\.)[a-z0-9-]+/g,
          '$1*',
        ),
      };
    if (cause instanceof SyntaxError) return { code: 'invalid_json', file };
    if ('code' in cause && typeof cause.code === 'string' && /^E[A-Z0-9_]{2,39}$/.test(cause.code))
      return { code: cause.code };
  }
}

export function runDesktopHost(
  dependencies: RuntimeServiceDependencies = {},
  distributableHeaders: readonly string[] = ['anthropic-version'],
  monitoringWorker?: import('./supervisor.js').DesktopMonitorWorker,
  enableCodexDistribution = false,
  accountEmbedding?: Parameters<typeof desktopMemoryConfiguration>[2],
) {
  let stage: string | undefined;
  const mode = process.argv[2] === 'serve-setup-worker' ? 'setup' : 'normal';
  const startupPhase = (phase: string) => {
    stage = phase;
    log.info('desktop.startup_phase', {
      phase,
      mode,
      workerElapsedMs: Math.round(process.uptime() * 1000),
    });
  };
  void main(
    dependencies,
    distributableHeaders,
    monitoringWorker,
    startupPhase,
    enableCodexDistribution,
    accountEmbedding,
  ).catch((error: unknown) => {
    // 只返回错误码，避免无效配置中的凭据进入输出。
    const code =
      error instanceof Error &&
      (/^desktop_[a-z_]+$/.test(error.message) ||
        ['credential_file_invalid', 'invalid_runtime_configuration', 'storage_in_use'].includes(
          error.message,
        ))
        ? error.message
        : 'desktop_host_failed';
    const errorType = error instanceof Error ? error.name : 'Unknown';
    if (stage && code !== 'storage_in_use') {
      // This last record is needed even when the configured Runtime log level is silent.
      configureLogging({ level: 'error' });
      log.error('desktop.startup_failed', {
        code,
        stage,
        mode,
        errorType,
        durationMs: Math.round(process.uptime() * 1000),
        error: startupError(error, stage) ?? { code },
      });
    } else log.error(code, { errorType });
    if (!process.argv[2]?.startsWith('serve'))
      process.stdout.write(JSON.stringify({ error: code }) + '\n');
    process.stdin.destroy();
    process.exitCode = code === 'storage_in_use' ? databaseBusyExitCode : 1;
  });
}
