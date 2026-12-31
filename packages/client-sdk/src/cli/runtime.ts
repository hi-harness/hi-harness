import { parseArgs } from 'node:util';
import {
  installableHarnessKinds,
  isInstallableHarnessKind,
  type ChatProfile,
  type ConversationView,
  type InstallableHarnessKind,
  type RuntimeModel,
  type RuntimeModelSelection,
  type RuntimePermission,
} from '@hi-harness/contracts';
import { selectRuntimeModel } from '@hi-harness/contracts/model';
import { GatewayClientError } from '../client.js';
import { clients, recordId, required, singleId, stringOption } from './common.js';
import { modelCommand, promptModel } from './model.js';
import { ask, confirm, interactive, select } from './prompt.js';

export const runtimeUsage = `  hh setup
  hh runtime list                                          List installations without probing each profile
  hh runtime install KIND
  hh runtime connect opencode|openclaw
  hh runtime models PROFILE_ID                             Check a profile and list native and custom models
  hh runtime use PROFILE_ID [--configuration CONFIG_ID | --model ID [--provider ID] [--account-provider ID]] [--permission ask|auto|full] [--effort LEVEL] [--yes]
  hh model list                                            List custom model configurations
  hh model add --name NAME --protocol responses|chat-completions --base-url URL --model ID [--api-key-stdin]
  hh model edit CONFIG_ID [--name NAME] [--model ID] [--api-key-stdin] [--revision N]`;

type Chat = ReturnType<typeof clients>['chat'];

const antigravityPathHint =
  'If already installed, add the directory containing agy or antigravity to the Runtime Service PATH and restart the service.';

async function optionalInstallation<T>(request: Promise<T>) {
  try {
    return await request;
  } catch (error) {
    if (error instanceof GatewayClientError && (error.status === 404 || error.status === 501))
      return;
    throw error;
  }
}

async function directory(chat: Chat) {
  const [profiles, main, status] = await Promise.all([
    chat.profiles(undefined, 'selection'),
    chat.mainConversation(),
    optionalInstallation(chat.harnessInstallation()),
  ]);
  const codex =
    status?.canManage &&
    status.codex &&
    profiles.some((p) => p.kind === 'codex' && p.usesHostInstallation)
      ? await optionalInstallation(chat.codexInstallation(true))
      : undefined;
  return {
    canManage: status?.canManage ?? null,
    installations: installableHarnessKinds.map((kind) => ({
      kind,
      installed: status?.[kind] ?? null,
    })),
    items: profiles.map((profile) => {
      const { kind, profileId, desktopDefaultConnection, availability } = profile;
      // An external endpoint or a pinned executable can work without a host installation.
      // When older services omit the flag, check only the profile the user chooses.
      const installed =
        profile.usesHostInstallation && isInstallableHarnessKind(kind)
          ? (status?.[kind] ?? null)
          : null;
      // Selection entries are placeholders except for a live default connection.
      let state = desktopDefaultConnection && availability === 'ready' ? 'ready' : 'unchecked';
      if (
        kind === 'codex' &&
        installed &&
        codex?.requiresLocalLogin &&
        codex.loginStatus === 'signedOut'
      )
        state = 'login_required';
      if (installed === false) state = 'not_installed';
      return {
        kind,
        profileId,
        installed,
        current: main.runtimeProfileId === profileId,
        availability: state,
        ...(state === 'unchecked' && { check: 'hh runtime models ' + profileId }),
        ...(kind === 'antigravity' && installed === false && { hint: antigravityPathHint }),
      };
    }),
  };
}

async function install(chat: Chat, kind: InstallableHarnessKind) {
  const status = await chat.harnessInstallation(kind);
  if (!status.canManage)
    throw new Error('This account cannot install runtimes on the service host');
  // The service resolves npm's latest WorkBuddy release on each explicit install.
  if (status[kind] && kind !== 'workbuddy') return { kind, status: 'already_installed' };

  // The POST waits for the host's probe. Progress is advisory and may be stale.
  process.stderr.write('Installing ' + kind + ' on the service host...\n');
  let active = true;
  let timer: NodeJS.Timeout;
  let phase: string | undefined;
  async function progress() {
    try {
      const item = (await chat.harnessInstallProgress()).find((item) => item.kind === kind);
      if (!active) return;
      if (
        item &&
        item.phase !== phase &&
        ['preparing', 'downloading', 'installing', 'checking'].includes(item.phase)
      ) {
        phase = item.phase;
        process.stderr.write(kind + ' ' + phase + '\n');
      }
      timer = setTimeout(progress, 1000);
    } catch (error) {
      if (active)
        process.stderr.write(
          'Install progress unavailable (' +
            (error instanceof GatewayClientError ? error.code : 'request_failed') +
            '), waiting for the host.\n',
        );
    }
  }
  timer = setTimeout(progress, 1000);
  try {
    const { version } = await chat.installHarness(kind);
    return { kind, status: 'installed', version };
  } catch (error) {
    if (!(error instanceof GatewayClientError))
      process.stderr.write('Installation result unknown. Check hh runtime list before retrying.\n');
    throw error;
  } finally {
    active = false;
    clearTimeout(timer);
  }
}

async function readyProfile(chat: Chat, profileId: string) {
  const profiles = await chat.profiles(undefined, true, profileId);
  let profile = profiles.find((row) => row.profileId === profileId);
  if (!profile) throw new Error('Unknown runtime profile. Check hh runtime list');
  if (profile.desktopDefaultConnection && profile.availability !== 'ready')
    profile = await chat.startDesktopDefault(false);
  if (profile.profileId !== profileId || profile.availability !== 'ready') {
    const reason = profile.connectionFailure ?? profile.unavailableReason;
    let hint = '';
    if (profile.usesHostInstallation) {
      if (profile.kind === 'antigravity' && !reason) hint = '. ' + antigravityPathHint;
      // Reconnecting can create a different OpenCode profile when the transport changes.
      if (profile.kind === 'openclaw' || profile.kind === 'opencode')
        hint =
          '. Run hh runtime connect ' +
          profile.kind +
          ' and check the returned profile ID before selecting it.';
    }
    throw new Error('Runtime unavailable: ' + (reason ?? profileId) + hint);
  }
  return profile;
}

function sameModel(a: RuntimeModelSelection, b?: RuntimeModelSelection) {
  return (
    a.id === b?.id &&
    a.provider === b.provider &&
    a.configurationId === b.configurationId &&
    a.accountProviderId === b.accountProviderId
  );
}

function describe(model: RuntimeModel) {
  if (model.configurationId)
    return (
      (interactive() ? model.name + ' (' + model.id + ') ' : '') +
      '--configuration ' +
      model.configurationId
    );
  return [
    interactive() && model.name,
    '--model ' + model.id,
    model.provider && '--provider ' + model.provider,
    model.accountProviderId && '--account-provider ' + model.accountProviderId,
  ]
    .filter(Boolean)
    .join(' ');
}

function chooseModel(
  models: RuntimeModel[],
  kind: string,
  previous: RuntimeModelSelection | undefined,
  canAdd: boolean,
) {
  if (models.length === 1 && !canAdd) return models[0]!;
  if (!interactive())
    throw new Error(
      'Ambiguous model. Specify a unique model or configuration:\n' +
        models.map(describe).join('\n'),
    );
  const luna = (m: RuntimeModel) => /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id);
  const recommended =
    models.find((m) => sameModel(m, previous)) ??
    (kind === 'codex'
      ? (models.find((m) => m.source === 'native' && luna(m)) ?? models.find(luna))
      : undefined) ??
    models.find((m) => m.isDefault) ??
    models[0];
  return select('Model', canAdd ? [...models, undefined] : models, (m) =>
    m
      ? describe(m) + ' [' + m.source + ']' + (m === recommended ? ' [recommended]' : '')
      : 'Add a custom model configuration',
  );
}

type Choice = {
  configuration?: string;
  model?: string;
  provider?: string;
  'account-provider'?: string;
  effort?: string;
  permission?: RuntimePermission;
};

async function useRuntime(
  chat: Chat,
  profile: ChatProfile,
  catalog: RuntimeModel[],
  choice: Choice,
  setup = false,
) {
  const { profileId, kind } = profile;
  const {
    configuration,
    model,
    provider,
    'account-provider': account,
    effort,
    permission,
  } = choice;
  const main = await chat.mainConversation();
  const previous = main.runtimeProfileId === profileId ? main.runtimeModel : undefined;
  const candidates = catalog.filter(
    (m) =>
      (!configuration || m.configurationId === configuration) &&
      (!model || m.id === model) &&
      (!provider || m.provider === provider) &&
      (!account || m.accountProviderId === account),
  );
  const available = candidates.filter((m) => m.available !== false);
  const protocols = setup ? (profile.modelProtocols ?? []) : [];
  if (!available.length && !protocols.length)
    throw new Error(
      candidates[0]?.unavailableReason ??
        'No matching available model. Check hh runtime models ' + profileId,
    );
  const keepCurrent = !configuration && !model && (permission || effort) && previous;
  let selected = keepCurrent
    ? available.find((m) => sameModel(m, previous))
    : await chooseModel(available, kind, previous, protocols.length > 0);
  if (!selected && protocols.length) {
    const created = await promptModel(chat, protocols);
    selected = (await chat.models(profileId)).find((m) => m.configurationId === created.id);
    if (!selected || selected.available === false)
      throw new Error(
        selected?.unavailableReason ??
          'Saved model is unavailable. Check hh runtime models ' + profileId,
      );
  }
  if (!selected)
    throw new Error('Current model is no longer available. Specify a model or configuration');
  if (effort && !selected.reasoningEfforts?.includes(effort))
    throw new Error(
      'Unsupported --effort. Supported levels: ' +
        (selected.reasoningEfforts?.join(', ') || 'none'),
    );
  const selection = selectRuntimeModel(selected);
  if (effort) selection.reasoningEffort = effort;
  else if (
    previous?.reasoningEffort &&
    sameModel(selected, previous) &&
    selected.reasoningEfforts?.includes(previous.reasoningEffort)
  )
    selection.reasoningEffort = previous.reasoningEffort;

  const matches = (view: ConversationView) =>
    view.runtimeProfileId === profileId &&
    sameModel(selection, view.runtimeModel) &&
    view.runtimeModel?.reasoningEffort === selection.reasoningEffort &&
    (!permission || view.runtimePermission === permission);
  const changed = !matches(main);
  let current = main;
  if (changed) {
    if (
      setup &&
      !(await confirm(
        'Use ' +
          profileId +
          ' / ' +
          describe(selected) +
          ' for main chat and goals that inherit it?',
      ))
    )
      throw new Error('Runtime selection cancelled');
    await chat.selectRuntime(main.conversationId, {
      profileId,
      model: selection,
      ...(permission && { permission }),
    });
    current = await chat.mainConversation();
    if (current.conversationId !== main.conversationId || !matches(current))
      throw new Error(
        'Saved runtime does not match the requested profile, model or permission. Check hh status',
      );
  }
  return {
    status: changed ? 'saved' : 'unchanged',
    agentId: current.agentId,
    conversationId: current.conversationId,
    profileId,
    model: current.runtimeModel,
    permission: current.runtimePermission ?? null,
  };
}

async function useCommand(chat: Chat, args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      configuration: stringOption,
      model: stringOption,
      provider: stringOption,
      'account-provider': stringOption,
      permission: stringOption,
      effort: stringOption,
      yes: { type: 'boolean' },
    },
  });
  const profileId = singleId(positionals, 'PROFILE_ID');
  for (const [key, value] of Object.entries(values))
    if (typeof value === 'string') required(value, '--' + key);
  const { permission, yes, ...choice } = values;
  if (choice.configuration && choice.model) throw new Error('Choose --configuration or --model');
  if (!choice.model && (choice.provider || choice['account-provider']))
    throw new Error('Provider flags require --model');
  if (
    permission !== undefined &&
    permission !== 'ask' &&
    permission !== 'auto' &&
    permission !== 'full'
  )
    throw new Error('Expected --permission ask|auto|full');
  if (permission === 'full') {
    process.stderr.write('Full permission allows unrestricted runtime access without approval.\n');
    if (!yes && (!interactive() || !(await confirm('Allow full permission?'))))
      throw new Error('Full permission requires confirmation or --yes');
  }
  const profile = await readyProfile(chat, profileId);
  // On the first switch the service may save the model but drop an unsupported
  // permission. OpenCode only exposes permission modes for its ACP profiles.
  if (permission) {
    const modes = 'permissionModes' in profile ? profile.permissionModes : undefined;
    if (Array.isArray(modes)) {
      if (!modes.includes(permission)) throw new Error('Unsupported permission for this profile');
    } else if (['dsh', 'openclaw', 'opencode'].includes(profile.kind)) {
      throw new Error('This profile does not support --permission');
    } else if (profile.kind === 'pi' && permission === 'auto') {
      throw new Error('Unsupported permission for this runtime. Choose ask or full');
    }
  }
  return useRuntime(chat, profile, await chat.models(profileId), {
    ...choice,
    ...(permission && { permission }),
  });
}

async function setup() {
  const { chat, gateway, device } = clients();
  if (!interactive())
    throw new Error('hh setup requires a terminal. Use hh runtime and hh model for scripts');
  const { account, agent } = await device.session();
  const displayName = await ask(
    [
      'Account: ' + account.accountId + ' (' + account.kind + ')',
      'Agent: ' + agent.name + ' (' + agent.agentId + ')',
      'Nickname [' + (account.displayName ?? '') + '] (Enter to keep):',
    ].join('\n'),
  );
  if (displayName && displayName !== account.displayName)
    await gateway.request('POST', '/v1/auth/profile', { displayName });

  const { items, installations, canManage } = await directory(chat);
  for (const { kind, installed } of installations) {
    if (
      (kind === 'opencode' || kind === 'openclaw') &&
      installed !== null &&
      !items.some((row) => row.kind === kind)
    )
      items.push({
        kind,
        profileId: '',
        installed,
        current: false,
        availability: 'managed connection',
      });
  }
  const selected = await select('Runtime on the service host', items, (item) =>
    [
      item.profileId || item.kind,
      item.availability === 'unchecked' ? 'select to check' : item.availability,
      item.current && '[current]',
    ]
      .filter(Boolean)
      .join(' '),
  );
  const { kind, installed } = selected;
  if (installed === false && isInstallableHarnessKind(kind)) {
    if (selected.hint) process.stderr.write(selected.hint + '\n');
    if (!canManage) throw new Error('Ask a service administrator to install ' + kind);
    if (!(await confirm('Install ' + kind + ' on the service host?')))
      throw new Error('Installation cancelled');
    await install(chat, kind);
  }

  let profileId = selected.profileId;
  if (!profileId && (kind === 'opencode' || kind === 'openclaw'))
    profileId = (await chat.connectHarness(kind)).profileId;
  const profile = await readyProfile(chat, profileId);
  const result = await useRuntime(chat, profile, await chat.models(profileId), {}, true);
  return { ...result, next: ['hh chat send --text "Hello"', 'hh connection list'] };
}

export async function runtimeCommand(
  group: 'runtime' | 'model' | 'setup',
  command: string | undefined,
  args: string[],
) {
  if (group === 'model') return modelCommand(command, args);
  if (group === 'setup') {
    if (command !== undefined || args.length) throw new Error('Expected hh setup');
    return setup();
  }
  const { chat } = clients();
  if (command === 'use') return useCommand(chat, args);
  if (command === 'list') {
    parseArgs({ args });
    return directory(chat);
  }
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const value = positionals.length === 1 ? positionals[0] : undefined;
  if (command === 'install') {
    if (!isInstallableHarnessKind(value))
      throw new Error('Expected KIND: ' + installableHarnessKinds.join('|'));
    return install(chat, value);
  }
  if (command === 'connect') {
    if (value !== 'opencode' && value !== 'openclaw') throw new Error('Expected opencode|openclaw');
    return { kind: value, ...(await chat.connectHarness(value)) };
  }
  if (command === 'models') {
    const profileId = recordId(value, 'PROFILE_ID');
    const profile = await readyProfile(chat, profileId);
    return {
      profileId,
      modelProtocols: profile.modelProtocols ?? [],
      items: await chat.models(profileId),
    };
  }
  throw new Error('Expected hh runtime list|install|connect|models|use');
}
