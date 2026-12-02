import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readLocalCodexLogin } from '@hh/credentials';
import {
  isLocalExecutableFile,
  readLocalConfigText,
  readWorkspaceText,
  updatePrivateTextFile,
} from '@hh/fs';
import { z } from 'zod';
import { prepareDesktop, readDesktopSettings, saveDetectedCodex } from './settings.js';
import {
  windows,
  binaryName,
  supported,
  probeTimeout,
  installProbeTimeout,
  type CodexUpdateProgress,
  releaseForStatus,
  codexHelperFailures,
  canStartAppServer,
  needsUpdate,
  versionForStatus,
  findWindowsCodex,
  isUsableCodex,
  validateCodexUpdate,
  selectCodexRelease,
  bundledCodex,
  distributionCodex,
} from '@hh/runtime-service/codex-install';
export {
  isUsableCodex,
  findWindowsCodex,
  codexHelperFailures,
} from '@hh/runtime-service/codex-install';
import { execFile } from 'node:child_process';
import type { CodexLoginStatus, CodexCliAvailability } from '@hh/contracts';
const loginMethods = [
  ['Logged in using ChatGPT', 'chatgpt'],
  ['Logged in using access token', 'accessToken'],
  ['Logged in using personal access token', 'personalAccessToken'],
  ['Logged in using workload identity', 'workloadIdentity'],
  ['Logged in using Amazon Bedrock API key', 'bedrockApiKey'],
  ['Logged in using Amazon Bedrock AWS access keys', 'bedrockAwsKeys'],
] as const;
export async function codexLoginStatus(
  path: string,
  home?: string,
  commandArgs: string[] = [],
): Promise<CodexLoginStatus> {
  if (!isAbsolute(path)) return 'unknown';
  return new Promise((resolve) => {
    execFile(
      path,
      [...commandArgs, 'login', 'status'],
      {
        windowsHide: true,
        env: { ...process.env, ...(home ? { CODEX_HOME: home } : {}) },
        timeout: probeTimeout,
        maxBuffer: 32_768,
      },
      (error, stdout, stderr) => {
        // 只返回识别到的状态，原始输出可能包含部分密钥。
        const lines = (stdout + '\n' + stderr).split(/\r?\n/).map((line) => line.trim());
        if (error) {
          resolve(error.code === 1 && lines.includes('Not logged in') ? 'signedOut' : 'unknown');
          return;
        }
        for (const [message, method] of loginMethods) {
          if (lines.includes(message)) return resolve(method);
        }
        const apiKey = lines.some((line) =>
          /^(?:API key configured|Logged in using an API key)(?: - |$)/i.test(line),
        );
        resolve(apiKey ? 'apiKey' : 'unknown');
      },
    );
  });
}

async function profileLoginStatus(
  path: string,
  home: string | undefined,
  reuseLocalLogin: boolean,
  commandArgs?: string[],
): Promise<CodexLoginStatus> {
  if (home && reuseLocalLogin && (await readLocalCodexLogin())) return 'localChatgpt';
  return codexLoginStatus(path, home, commandArgs);
}

async function persistDetected(
  directory: string,
  resources: string,
  settings: Awaited<ReturnType<typeof prepareDesktop>>,
  command: string | null | undefined,
) {
  if (!command || command === settings.codexPath) return command;
  const latest = await readDesktopSettings(directory);
  if (
    latest.codexPath !== settings.codexPath ||
    latest.chosenCodexPath !== settings.chosenCodexPath
  )
    throw new Error('desktop_codex_update_configuration_changed');
  await saveDetectedCodex(directory, resources, command);
  return command;
}
export async function resolveBundledCodex(
  directory: string,
  resources: string,
  onProgress?: (p: CodexUpdateProgress) => void,
) {
  const settings = await prepareDesktop(directory, resources);
  return (
    (await persistDetected(
      directory,
      resources,
      settings,
      await bundledCodex(directory, resources, settings, onProgress),
    )) ?? undefined
  );
}
export async function prepareDistributedCodex(
  directory: string,
  resources: string,
  localCandidates: string[],
  onProgress?: (p: CodexUpdateProgress) => void,
) {
  const settings = await prepareDesktop(directory, resources);
  return persistDetected(
    directory,
    resources,
    settings,
    await distributionCodex(directory, resources, settings, localCandidates, onProgress),
  );
}
const devConfigSchema = z.looseObject({
  profiles: z.array(
    z.looseObject({
      kind: z.string(),
      profileId: z.string().optional(),
      command: z.string().optional(),
      commandArgs: z.array(z.string()).optional(),
      codexHome: z.string().optional(),
      reuseLocalCodexLogin: z.boolean().optional(),
    }),
  ),
});

async function readDevConfig(profileFile: string, managedRoot?: string) {
  if (managedRoot && resolve(profileFile) !== profileFile)
    throw new Error('desktop_codex_update_configuration_changed');
  const content = managedRoot
    ? await readWorkspaceText(managedRoot, relative(managedRoot, profileFile))
    : await readLocalConfigText(profileFile);
  return devConfigSchema.parse(JSON.parse(content ?? ''));
}

async function resolveDevCodexCommand(profileFile: string, command: string) {
  const candidates =
    isAbsolute(command) || command.includes('/') || (windows && command.includes('\\'))
      ? [resolve(dirname(profileFile), command)]
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, windows && command === 'codex' ? binaryName : command));
  for (const candidate of candidates) {
    if (await isLocalExecutableFile(candidate)) return candidate;
  }
  return '';
}

export async function devCodexCliStatus(
  directory: string,
  profileFile: string,
  managedRoot?: string,
) {
  const config = await readDevConfig(profileFile, managedRoot);
  const profiles = config.profiles.filter((p) => p.kind === 'codex');
  const commands = new Set(profiles.map((p) => p.command ?? 'codex'));
  let cliAvailability: CodexCliAvailability = commands.size === 1 ? 'unavailable' : 'unknown';
  const [command] = commands;
  const path =
    commands.size === 1 && command ? await resolveDevCodexCommand(profileFile, command) : '';
  const currentVersion = commands.size === 1 ? await versionForStatus(path) : undefined;
  const [profile] = profiles;
  let loginStatus: CodexLoginStatus = 'unknown';
  if (path && currentVersion && profile) {
    cliAvailability = (await canStartAppServer(
      path,
      probeTimeout,
      profiles.length === 1 ? profile.commandArgs : undefined,
    ))
      ? 'available'
      : 'unavailable';
    // 多个配置共用 CLI 时，只有认证目录和启动参数一致才能展示同一登录结果。
    const sameLogin = profiles.every(
      (p) =>
        p.codexHome === profile.codexHome &&
        Boolean(p.reuseLocalCodexLogin) === Boolean(profile.reuseLocalCodexLogin) &&
        JSON.stringify(p.commandArgs ?? []) === JSON.stringify(profile.commandArgs ?? []),
    );
    if (sameLogin) {
      loginStatus = await profileLoginStatus(
        path,
        profile.codexHome ? resolve(dirname(profileFile), profile.codexHome) : undefined,
        profile.reuseLocalCodexLogin === true,
        profile.commandArgs,
      );
    }
  }
  const release = supported ? await releaseForStatus(directory) : null;
  const managed = Boolean(managedRoot) && profiles.length === 1 && supported;
  return {
    currentVersion,
    cliAvailability,
    loginStatus,
    recommendedVersion: release?.recommendedVersion ?? null,
    latestVersionIsCached: release?.latestVersionIsCached ?? false,
    canUpdate:
      managed &&
      cliAvailability === 'available' &&
      !!release?.release &&
      needsUpdate(currentVersion, release.release.version),
    canRepair: managed && cliAvailability === 'unavailable',
    helperFailures: [],
    restartRequired: false,
  };
}

export async function codexCliStatus(directory: string, runningPath: string) {
  const settings = await readDesktopSettings(directory);
  const [currentVersion, { release, recommendedVersion, latestVersionIsCached }, helperFailures] =
    await Promise.all([
      versionForStatus(runningPath),
      supported
        ? releaseForStatus(directory)
        : { release: null, recommendedVersion: null, latestVersionIsCached: false },
      codexHelperFailures(runningPath),
    ]);
  const nextPath =
    windows && !(settings.codexPath === runningPath && typeof currentVersion === 'string')
      ? await findWindowsCodex(settings.codexPath)
      : settings.codexPath;
  const restartRequired =
    Boolean(nextPath) && nextPath !== runningPath && (windows || (await isUsableCodex(nextPath)));
  const healthy =
    typeof currentVersion === 'string' &&
    helperFailures.length === 0 &&
    (await canStartAppServer(runningPath));
  const cliAvailability: CodexCliAvailability = healthy ? 'available' : 'unavailable';
  const local = settings.isolatedCodexHome ? await readLocalCodexLogin() : undefined;
  const loginStatus: CodexLoginStatus =
    settings.isolatedCodexHome && settings.reuseLocalCodexLogin
      ? local &&
        (!settings.localCodexAccountKey || settings.localCodexAccountKey === local.accountKey)
        ? 'localChatgpt'
        : 'signedOut'
      : typeof currentVersion === 'string'
        ? await codexLoginStatus(
            runningPath,
            settings.isolatedCodexHome ? join(directory, 'codex-home') : undefined,
          )
        : 'unknown';
  return {
    currentVersion,
    cliAvailability,
    loginStatus,
    runningPath,
    pendingPath: windows && restartRequired ? nextPath : undefined,
    accountManageable: settings.isolatedCodexHome === true,
    preferLocalAccount: settings.reuseLocalCodexLogin === undefined,
    localAccountKey: local?.accountKey,
    accountChangePending: Boolean(
      await readLocalConfigText(join(directory, 'codex-account-change.json'), { optional: true }),
    ),
    recommendedVersion,
    latestVersionIsCached,
    restartRequired,
    helperFailures: runningPath ? helperFailures : [],
    canRepair: supported && !restartRequired && !healthy,
    canUpdate:
      !!release && !restartRequired && healthy && needsUpdate(currentVersion, release.version),
  };
}

export async function updateCodexCli(
  directory: string,
  resources: string,
  expectedVersion: string | null,
  onProgress?: (progress: CodexUpdateProgress) => void,
  { setup = false, localCandidates = [] }: { setup?: boolean; localCandidates?: string[] } = {},
) {
  validateCodexUpdate(expectedVersion);
  const { codexPath } = await readDesktopSettings(directory);
  const command = await selectCodexRelease(directory, expectedVersion, onProgress, {
    codexPath,
    localCandidates,
  });
  if (setup) return command;
  if ((await readDesktopSettings(directory)).codexPath !== codexPath)
    throw new Error('desktop_codex_update_configuration_changed');
  if (command !== codexPath) await saveDetectedCodex(directory, resources, command);
  return command;
}

export async function updateDevCodexCli(
  directory: string,
  profileFile: string,
  managedRoot: string,
  expectedVersion: string | null,
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  validateCodexUpdate(expectedVersion);
  const config = await readDevConfig(profileFile, managedRoot);
  const profiles = config.profiles.filter((p) => p.kind === 'codex');
  const [original] = profiles;
  if (!original || profiles.length !== 1)
    throw new Error('desktop_codex_update_configuration_changed');
  const oldPath = await resolveDevCodexCommand(profileFile, original.command ?? 'codex');
  const current = await versionForStatus(oldPath);
  if (
    current &&
    (expectedVersion === null || !needsUpdate(current, expectedVersion)) &&
    (await canStartAppServer(oldPath, probeTimeout, original.commandArgs))
  )
    return { path: oldPath, changed: false };
  const path = await selectCodexRelease(directory, expectedVersion, onProgress);
  if (
    original.commandArgs?.length &&
    !(await canStartAppServer(path, installProbeTimeout, original.commandArgs))
  )
    throw new Error('desktop_codex_app_server_unavailable');

  // 下载期间允许修改其他执行器或登录配置，只在原配置仍指向同一命令时切换。
  await readDevConfig(profileFile, managedRoot);
  await updatePrivateTextFile(profileFile, (text) => {
    const latest = devConfigSchema.parse(JSON.parse(text ?? ''));
    const targets = latest.profiles.filter((p) => p.kind === 'codex');
    const [target] = targets;
    if (
      !target ||
      targets.length !== 1 ||
      target.profileId !== original.profileId ||
      target.command !== original.command ||
      JSON.stringify(target.commandArgs) !== JSON.stringify(original.commandArgs)
    )
      throw new Error('desktop_codex_update_configuration_changed');
    target.command = path;
    return JSON.stringify(latest, null, 2) + '\n';
  });
  return { path, changed: true };
}
