import { dirname, join } from 'node:path';
import { isLocalExecutableFile } from '@hh/fs';
import { z } from 'zod';
import { createRuntimeSecretStore, readLocalCodexLogin } from '@hh/credentials';
import { configureLogging, createLogger } from '@hh/observability';
import { databaseBusyExitCode, findHarnessTool } from '@hh/runtime-service/launch-control';
import {
  prepareDesktop,
  readDesktopSettings,
  saveCodexIsolation,
  saveDesktopSettings,
  queueCodexAccountChange,
  saveDetectedCodex,
} from './settings.js';
import { writeDesktopBundle } from './bundle.js';
import { superviseRuntime } from './supervisor.js';
import { prepareLocalLaunch } from './launch.js';
import {
  codexCliStatus,
  codexHelperFailures,
  isUsableCodex,
  codexLoginStatus,
  prepareDistributedCodex,
  devCodexCliStatus,
  updateDevCodexCli,
  updateCodexCli,
} from './codex-cli.js';
import { codexArchiveIds, hideOldCodexThreads, restoreOldCodexThreads } from './codex-archive.js';
configureLogging({
  sink: (line) => {
    process.stderr.write(line + '\n');
  },
});
const log = createLogger('desktop-host');
process.on('uncaughtExceptionMonitor', (error) =>
  log.error('runtime.uncaught_exception', { error }),
);
const devCodexProfile = z.strictObject({
  profileFile: z.string().min(1),
  managedRoot: z.string().min(1),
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
  distributableHeaders: readonly string[],
  monitoringWorker: import('./supervisor.js').DesktopMonitorWorker | undefined,
  startupPhase: (phase: string) => void,
  enableCodexDistribution = false,
) {
  const [command, directory, resources, nonce, port] = process.argv.slice(2);
  if (!directory || !resources) throw new Error('desktop_host_arguments_required');
  if (command === 'serve' || command === 'serve-setup') {
    if (!nonce || !/^[a-zA-Z0-9-]{1,100}$/.test(nonce)) throw new Error('desktop_nonce_required');
    startupPhase('launch_configuration');
    process.exitCode = await superviseRuntime({
      directory,
      resources,
      setup: command === 'serve-setup',
      monitoringWorker,
      entry: join(dirname(process.argv[1]!), 'runtime.js'),
      prepare: (detectedCodex) =>
        prepareLocalLaunch(
          directory,
          resources,
          nonce,
          command === 'serve-setup',
          port,
          enableCodexDistribution,
          detectedCodex,
        ),
    });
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
  distributableHeaders: readonly string[] = ['anthropic-version'],
  monitoringWorker?: import('./supervisor.js').DesktopMonitorWorker,
  enableCodexDistribution = false,
) {
  let stage: string | undefined;
  const mode = process.argv[2] === 'serve-setup' ? 'setup' : 'normal';
  const startupPhase = (phase: string) => {
    stage = phase;
    log.info('desktop.startup_phase', {
      phase,
      mode,
      workerElapsedMs: Math.round(process.uptime() * 1000),
    });
  };
  void main(distributableHeaders, monitoringWorker, startupPhase, enableCodexDistribution).catch(
    (error: unknown) => {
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
    },
  );
}
