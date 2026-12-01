import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeSecretStore } from '@hh/credentials';
import { isLocalExecutableFile, readLocalConfigText, writePrivateTextFile } from '@hh/fs';
import type { HhConfigFile } from '@hh/runtime-service';
import type { RuntimeReady, RuntimeLaunchInput } from '@hh/runtime-service/launch-control';
import { decisionSecretKey, readDesktopSettings, writeLaunchConfiguration } from './settings.js';
import { resolveBundledCodex, findWindowsCodex } from './codex-cli.js';
import { selectedMemoryEnvironment } from './memory-environment.js';

export async function prepareLocalLaunch(
  directory: string,
  resources: string,
  nonce: string,
  setup: boolean,
  port: string | undefined,
  enableCodexDistribution: boolean,
  detectedCodex: string | undefined,
) {
  if (process.platform === 'win32') {
    const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
    await writePrivateTextFile(
      join(directory, '.runtime/desktop-environment.json'),
      JSON.stringify({ systemLanguage: locale, timeZone, operatingSystem: 'Windows' }),
    ).catch(() => process.stderr.write('desktop.device_environment_unavailable\n'));
  }
  const secrets = createRuntimeSecretStore(join(directory, 'auth/model-tokens.json'));
  const bundledPath =
    enableCodexDistribution && !setup ? await resolveBundledCodex(directory, resources) : undefined;
  const { ingestion, runtimeConfigured, codexPath } = await writeLaunchConfiguration(
    directory,
    resources,
    setup,
    bundledPath ?? detectedCodex ?? (process.platform === 'win32' ? findWindowsCodex : undefined),
  );
  // The embedded ChatGPT CLI can hang on background memory requests while the
  // standalone CLI remains healthy. Keep the selected runtime path unchanged;
  // use the standalone binary only for the independent memory worker.
  const memoryCodexPath = codexPath?.includes('/ChatGPT.app/')
    ? join(homedir(), '.local/bin/codex')
    : codexPath;
  const memoryCommand =
    memoryCodexPath && (await isLocalExecutableFile(memoryCodexPath)) ? memoryCodexPath : undefined;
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
  const hh: HhConfigFile = JSON.parse((await readLocalConfigText(configFile))!);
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
    } else env[selected.decision.tokenEnv] = token;
  }
  if (setup) {
    delete selected.runtimeConfigPath;
    selected.decision = { enabled: false };
  }
  const collector = join(directory, 'collector');
  const source = ingestion['macos'] as { connectionId: string; deviceId: string };
  const input: RuntimeLaunchInput = {
    file: selected,
    directory,
    resources,
    env,
    memoryEnvironment: selectedMemoryEnvironment(selected.memory, process.env),
    diagnostics: {
      logPath: join(directory, 'runtime.log'),
      build: JSON.parse(
        (await readLocalConfigText(join(resources, 'build-info.json'), { optional: true })) ??
          'null',
      ),
    },
  };
  return {
    input,
    memoryCommand,
    warnings,
    async needsCliRestart() {
      return (await readDesktopSettings(directory)).codexPath !== codexPath;
    },
    async ready(info: RuntimeReady, workerPid: number) {
      if (hh.gateway?.port === 0) {
        const current: HhConfigFile = JSON.parse((await readLocalConfigText(configFile))!);
        current.gateway = { ...current.gateway, port: Number(new URL(info.url).port) };
        await writePrivateTextFile(configFile, JSON.stringify(current, null, 2) + '\n');
      }
      const connection = JSON.parse(
        (await readLocalConfigText(join(info.dataRoot, 'desktop-connection.json')))!,
      );
      await writePrivateTextFile(join(collector, 'control'), '');
      await writePrivateTextFile(
        join(directory, 'desktop-ready.json'),
        JSON.stringify({
          nonce,
          workerPid,
          hostPid: process.pid,
          codexPath,
          canApplyCodex: info.canRestart,
          warnings,
          config: {
            ...connection,
            ...(process.platform === 'win32'
              ? {}
              : {
                  ...source,
                  queuePath: join(collector, 'queue.sqlite'),
                  statusPath: join(collector, 'status.json'),
                  controlPath: join(collector, 'control'),
                }),
          },
        }),
      );
    },
  };
}
