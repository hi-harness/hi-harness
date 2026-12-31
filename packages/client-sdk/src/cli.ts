import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  pluginInstallOptions,
  pluginUninstallCommand,
  pluginUninstallOptions,
  pluginUpdateCommand,
  pluginUpdateOptions,
  type AccountLoginResult,
  type ChannelConnection,
  type DirectAccessSettingsUpdate,
  type PluginView,
  type RecallMode,
} from '@hi-harness/contracts';
import { createChatClient } from './chat.js';
import { createGatewayClient, GatewayClientError } from './client.js';
import { createDeviceClient } from './device.js';
import { createIngestionClient } from './ingestion.js';
import { createMemoryClient } from './memory.js';

const statusUsage = 'hh status [--json]';
const connectorUsage = 'hh connector list [--json]';
const connectorStatusUsage = 'hh connector status <connectionId> [--json]';
const uninstallUsage = 'hh uninstall <target> [--id|--package] [--purge]';
const usage = `Usage
  ${statusUsage}                                       Read the Gateway protocol, execution and storage modes
  hh plugin create <name>                                  Create a new local extension project (name or @scope/name)
  hh plugin list                                           List plugins for the selected assistant
  hh plugin info <id>                                      Inspect a plugin by manifest ID
  hh plugin enable <id>                                    Enable a plugin by manifest ID
  hh plugin disable <id>                                   Disable a plugin by manifest ID
  hh plugin validate [directory|file.tgz]                   Check a built plugin offline (default: current directory)
  ${connectorUsage}                               List saved connections for the selected Agent
  ${connectorStatusUsage}               Inspect a saved connection by ID
  hh connector status --id=<connectionId> [--json]          Accept IDs starting with a dash
  hh install <package>[@version] [--allow=permission,...]    Install and enable a trusted npm plugin
  hh update [package] [--check] [--allow=permission,...]     Grant new permissions only for a named update
  ${uninstallUsage}           Uninstall by plugin ID or package name
                                                            Keep plugin-owned local data unless --purge is set
  hh memory generate --profile ID --text TEXT [--request-id ID] [--wait-seconds SECONDS]
  hh memory recall --query TEXT [--mode hybrid|keyword|vector|graph] [--top-k COUNT]
  hh chat send --text TEXT [--profile ID | --conversation ID] [--request-id ID] [--wait-seconds SECONDS]
  hh account register --username EMAIL --password-stdin [--transfer-guest]
  hh account login --username EMAIL --password-stdin
  hh device status
  hh device enable [--host IP] [--port PORT] [--endpoint HTTPS_ORIGIN]...
  hh device disable
  hh device pair [--endpoint HTTPS_ORIGIN]
  hh device clear-pairing
  hh device list
  hh device revoke <deviceId>

Set HH_URL and HH_API_TOKEN to connect. Set HH_AGENT_ID to select an Agent.
For multi-device commands, set HH_ACCOUNT_TOKEN for the formal account session and HH_API_TOKEN for the host credential.
Commands print JSON. Set --wait-seconds 0 to return after message acceptance.`;

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(name + ' is required');
  return value;
}

function count(value: string, name: string, min: number, max: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max)
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max);
  return number;
}

async function poll<T>(
  deadline: number,
  check: () => Promise<T | undefined>,
): Promise<T | undefined> {
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(remaining, 1000));
  }
}

function clients() {
  const gateway = createGatewayClient({
    baseUrl: required(process.env.HH_URL, 'HH_URL'),
    token: required(process.env.HH_API_TOKEN, 'HH_API_TOKEN'),
    ...(process.env.HH_AGENT_ID ? { agentId: process.env.HH_AGENT_ID } : {}),
  });
  const transport = {
    request: (path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) =>
      gateway.request(method, path, body),
  };
  return {
    gateway,
    chat: createChatClient(transport),
    ingestion: createIngestionClient(transport),
    memory: createMemoryClient(transport),
  };
}

async function serviceStatus() {
  const status = await clients()
    .gateway.status()
    .catch((error: unknown) => {
      // A remote Gateway can include private data in both its error and its response body.
      if (error instanceof GatewayClientError)
        throw new Error(`Gateway request failed (HTTP ${error.status})`);
      if (error instanceof SyntaxError) throw new Error('Invalid Gateway status response');
      throw new Error('Could not read Gateway status. Check HH_URL and the Runtime Service.');
    });
  if (
    !status ||
    status.protocolVersion !== 1 ||
    !['unconfigured', 'debug_echo', 'external'].includes(status.execution) ||
    !['sqlite', 'injected'].includes(status.persistence)
  )
    throw new Error('Invalid Gateway status response');
  const { protocolVersion, execution, persistence } = status;
  return { protocolVersion, execution, persistence };
}

async function connector(command: string | undefined, args: string[]) {
  const positionals = args.at(-1) === '--json' ? args.slice(0, -1) : args;
  const [value] = positionals;
  const id = value?.startsWith('--id=')
    ? value.slice(5)
    : value?.startsWith('-')
      ? undefined
      : value;
  const list = command === 'list' && positionals.length === 0;
  const status = command === 'status' && positionals.length === 1 && id?.trim();
  if (!list && !status) throw new Error('Usage: ' + connectorUsage + ' or ' + connectorStatusUsage);

  const connections = await clients().ingestion.connections();
  if (list) return connections.map(connectionSummary);
  const connection = connections.find((entry) => entry.connectionId === id);
  if (!connection) throw new Error('Connection not found for the selected Agent');
  return connectionSummary(connection);
}

function connectionSummary(connection: ChannelConnection) {
  const { connectionId, pluginId, applicationId, state, lastError, missingPermissionSources } =
    connection;
  return { connectionId, pluginId, applicationId, state, lastError, missingPermissionSources };
}

const stringOption = { type: 'string' } as const;
const sourceOptions = {
  text: stringOption,
  'request-id': stringOption,
  'wait-seconds': stringOption,
};

async function generate(args: string[]) {
  const { values } = parseArgs({ args, options: { ...sourceOptions, profile: stringOption } });
  const profile = required(values.profile, '--profile');
  const source = required(values.text, '--text');
  const requestId = required(values['request-id'] ?? randomUUID(), '--request-id');
  const waitSeconds = count(values['wait-seconds'] ?? '1200', '--wait-seconds', 0, 3600);
  const { chat } = clients();

  const { conversationId } = await chat.createHistoryDraft(profile, requestId);
  const accepted = await chat.send(conversationId, source, requestId);
  const message = accepted.messages.find(
    (item) => item.role === 'user' && item.clientMessageId === requestId,
  );
  const receipt = { conversationId, requestId, messageId: message?.id };
  if (!waitSeconds) return { status: 'accepted', ...receipt };
  if (!message) return { status: 'source_unconfirmed', ...receipt };

  const deadline = Date.now() + waitSeconds * 1000;
  const sourceId = 'message:' + message.id;
  const entries = await poll(deadline, async () => {
    let cursor: string | undefined;
    do {
      const page = await chat.memoryEntries({ limit: 100, ...(cursor ? { cursor } : {}) });
      const matches = page.items.filter(
        (entry) =>
          entry.origin === 'memory-compress' &&
          entry.evidence?.some((evidence) => evidence.sourceId === sourceId),
      );
      if (matches.length) return matches;
      cursor = page.nextCursor;
    } while (cursor && Date.now() < deadline);
  });
  return entries
    ? { status: 'generated', ...receipt, entries }
    : { status: 'timed_out', ...receipt };
}

function recallMode(value: string): RecallMode {
  if (value === 'hybrid' || value === 'keyword' || value === 'vector' || value === 'graph')
    return value;
  throw new Error('--mode must be hybrid, keyword, vector, or graph');
}

async function recall(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { query: stringOption, mode: stringOption, 'top-k': stringOption },
  });
  const query = required(values.query, '--query');
  const mode = recallMode(values.mode ?? 'hybrid');
  const topK = values['top-k'] === undefined ? undefined : count(values['top-k'], '--top-k', 1, 50);
  return clients().memory.recall({ query, mode, ...(topK === undefined ? {} : { topK }) });
}

async function send(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { ...sourceOptions, profile: stringOption, conversation: stringOption },
  });
  if (values.profile !== undefined && values.conversation !== undefined)
    throw new Error('Use either --profile or --conversation');
  const text = required(values.text, '--text');
  const requestId = required(values['request-id'] ?? randomUUID(), '--request-id');
  const waitSeconds = count(values['wait-seconds'] ?? '120', '--wait-seconds', 0, 3600);
  const { chat } = clients();

  const conversationId =
    values.conversation !== undefined
      ? required(values.conversation, '--conversation')
      : values.profile === undefined
        ? (await chat.mainConversation()).conversationId
        : (await chat.main(required(values.profile, '--profile'))).conversationId;
  const update = pluginUpdateCommand(text);
  const uninstall = pluginUninstallCommand(text);
  if (update || uninstall || pluginInstallOptions(text)) {
    const result = update
      ? await chat.updatePluginsFromChat(conversationId, text, requestId)
      : uninstall
        ? await chat.uninstallPluginFromChat(conversationId, text, requestId)
        : await chat.installPluginFromChat(conversationId, text, requestId);
    const message = result.messages.find((item) => item.clientMessageId === requestId);
    return { status: 'accepted', conversationId, requestId, messageId: message?.id };
  }
  const accepted = await chat.send(conversationId, text, requestId);
  const message = accepted.messages.find(
    (item) => item.role === 'user' && item.clientMessageId === requestId,
  );
  const receipt = { conversationId, requestId, messageId: message?.id };
  if (!waitSeconds) return { status: 'accepted', ...receipt };
  if (!message) return { status: 'source_unconfirmed', ...receipt };

  const deadline = Date.now() + waitSeconds * 1000;
  let snapshot = accepted;
  const run = await poll(deadline, async () => {
    const active = snapshot.runs
      ?.filter(({ trigger }) => trigger.kind === 'human' && trigger.messageId === message.id)
      .at(-1);
    if (active && active.status !== 'starting' && active.status !== 'running') return active;
    if (active && snapshot.userInputRequests?.some(({ runId }) => runId === active.runId))
      return { ...active, status: 'awaiting_input' as const };
    snapshot = await chat.get(conversationId);
  });
  if (!run) return { status: 'timed_out', ...receipt };
  const runReceipt = { ...receipt, runId: run.runId };
  if (run.status === 'awaiting_input') return { status: run.status, ...runReceipt };

  const detail = await chat.run(conversationId, run.runId);
  const reply =
    snapshot.messages
      .filter(
        (item) =>
          item.role === 'assistant' &&
          !item.userInputRequest &&
          (item.runId === run.runId ||
            (item.source?.kind === 'speak' && item.source.runId === run.runId)),
      )
      .map((item) => item.text)
      .filter(Boolean)
      .join('\n') ||
    detail.messages
      .filter((item) => item.role === 'assistant' && item.phase !== 'commentary')
      .flatMap(({ content }) =>
        content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
      )
      .join('\n');
  return {
    status: detail.status,
    ...runReceipt,
    ...(detail.failureReason ? { failureReason: detail.failureReason } : {}),
    reply,
  };
}

async function readPasswordFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const password = Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
  if (!password) throw new Error('Password on stdin is required');
  return password;
}

async function rawGatewayJson<T>(
  baseUrlInput: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers?: Readonly<Record<string, string>>,
): Promise<T> {
  const base = new URL(baseUrlInput);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new Error('Expected HTTP service URL');
  }
  const response = await fetch(base.origin + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = (await response.json()) as {
    error?: { code?: string; message?: string; requestId?: string };
  };
  if (!response.ok) {
    throw new GatewayClientError(
      response.status,
      result.error?.code ?? 'http_error',
      result.error?.message ?? 'Request failed',
      result.error?.requestId ?? '',
    );
  }
  return result as T;
}

function deviceClient(options: { requireAccountToken?: boolean; requireHostCredential?: boolean }) {
  const baseUrl = required(process.env.HH_URL, 'HH_URL');
  const accountToken = process.env.HH_ACCOUNT_TOKEN?.trim();
  const hostToken = process.env.HH_API_TOKEN?.trim();
  const bearer = options.requireAccountToken
    ? required(accountToken, 'HH_ACCOUNT_TOKEN')
    : required(accountToken || hostToken, 'HH_ACCOUNT_TOKEN or HH_API_TOKEN');
  if (options.requireHostCredential) required(hostToken, 'HH_API_TOKEN');
  const gateway = createGatewayClient({ baseUrl, token: bearer });
  const extraHeaders = hostToken ? { 'X-HH-Host-Credential': hostToken } : undefined;
  return createDeviceClient({
    request: (path, method = 'GET', body) =>
      gateway.request(method, path, body, undefined, extraHeaders),
  });
}

async function accountRegister(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      username: stringOption,
      'password-stdin': { type: 'boolean' },
      'transfer-guest': { type: 'boolean' },
    },
  });
  const username = required(values.username, '--username');
  if (!values['password-stdin']) throw new Error('--password-stdin is required');
  const password = await readPasswordFromStdin();
  const baseUrl = required(process.env.HH_URL, 'HH_URL');
  const hostToken = process.env.HH_API_TOKEN?.trim();
  let transferGuest: string | undefined;
  if (values['transfer-guest']) {
    const token = required(hostToken, 'HH_API_TOKEN (required for --transfer-guest)');
    const providers = await rawGatewayJson<{ transferGuest?: string }>(
      baseUrl,
      'GET',
      '/v1/auth/providers',
      undefined,
      { Authorization: 'Bearer ' + token },
    );
    if (!providers.transferGuest) {
      throw new Error('No local guest space available to transfer');
    }
    transferGuest = providers.transferGuest;
  }
  return rawGatewayJson<AccountLoginResult>(
    baseUrl,
    'POST',
    '/v1/auth/register',
    { username, password, ...(transferGuest ? { transferGuest } : {}) },
    transferGuest && hostToken ? { Authorization: 'Bearer ' + hostToken } : undefined,
  );
}

async function accountLogin(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      username: stringOption,
      'password-stdin': { type: 'boolean' },
    },
  });
  const username = required(values.username, '--username');
  if (!values['password-stdin']) throw new Error('--password-stdin is required');
  const password = await readPasswordFromStdin();
  const baseUrl = required(process.env.HH_URL, 'HH_URL');
  return rawGatewayJson<AccountLoginResult>(baseUrl, 'POST', '/v1/auth/login', {
    username,
    password,
  });
}

async function deviceCommand(command: string | undefined, args: string[]) {
  if (command === 'status') {
    return deviceClient({ requireHostCredential: false }).directAccessStatus();
  }
  if (command === 'enable') {
    const { values } = parseArgs({
      args,
      options: {
        host: stringOption,
        port: stringOption,
        endpoint: { type: 'string', multiple: true },
      },
    });
    const update: DirectAccessSettingsUpdate = {
      enabled: true,
      ...(values.host ? { host: values.host } : {}),
      ...(values.port !== undefined ? { port: count(values.port, '--port', 0, 65535) } : {}),
      ...(values.endpoint && values.endpoint.length > 0
        ? { customEndpoints: values.endpoint }
        : {}),
    };
    return deviceClient({ requireHostCredential: true }).updateDirectAccess(update);
  }
  if (command === 'disable') {
    return deviceClient({ requireHostCredential: true }).updateDirectAccess({ enabled: false });
  }
  if (command === 'pair') {
    const { values } = parseArgs({
      args,
      options: { endpoint: stringOption },
    });
    return deviceClient({ requireAccountToken: true, requireHostCredential: true }).createPairing(
      values.endpoint ? { endpoint: values.endpoint } : undefined,
    );
  }
  if (command === 'clear-pairing') {
    return deviceClient({ requireAccountToken: true, requireHostCredential: true }).clearPairing();
  }
  if (command === 'list') {
    return deviceClient({ requireAccountToken: true }).listDevices();
  }
  if (command === 'revoke') {
    const deviceId = required(args[0], '<deviceId>');
    return deviceClient({ requireAccountToken: true, requireHostCredential: true }).revokeDevice(
      deviceId,
    );
  }
  throw new Error('Unknown device command. Run hh --help for usage.');
}

// Project only user-facing metadata. Runtime views also contain private configuration.
function pluginSummary(view: PluginView) {
  const { id, name, kind, version } = view.manifest;
  return {
    id,
    name,
    kind,
    version,
    state: view.state,
    desiredEnabled: view.desiredEnabled,
    source: view.developmentTrial ? 'trial' : view.packageName ? 'npm' : 'bundled',
    packageName: view.packageName,
  };
}

async function pluginCommand(command: string | undefined, args: string[]) {
  if (command === 'validate') {
    if (args.length > 1 || args[0]?.startsWith('-') || args[0] === '')
      throw new Error('Usage: hh plugin validate [directory|file.tgz]');
    const { validatePluginPackage } = await import('@hi-harness/plugin-sdk/validate');
    return validatePluginPackage(args[0] ?? '.');
  }
  if (command === 'create') {
    if (args.length !== 1 || !args[0]) throw new Error('Usage: hh plugin create <name>');
    const { createPluginProject } = await import('@hi-harness/plugin-sdk/validate');
    return createPluginProject(args[0]);
  }
  if (command === 'list') {
    if (args.length) throw new Error('Usage: hh plugin list');
    return (await clients().chat.plugins()).items.map(pluginSummary);
  }
  if (command !== 'info' && command !== 'enable' && command !== 'disable')
    throw new Error('Unknown plugin command. Run hh --help for usage.');
  const [id] = args;
  if (args.length !== 1 || !id || !/^[a-z][a-z0-9-]{0,63}$/.test(id))
    throw new Error('Usage: hh plugin ' + command + ' <id>');
  const { chat } = clients();
  if (command !== 'info')
    return pluginSummary(await chat.setPluginEnabled(id, command === 'enable'));
  const view = (await chat.plugins()).items.find((item) => item.manifest.id === id);
  if (!view) throw new Error('Plugin not found: ' + id);
  const { details } = view;
  return {
    ...pluginSummary(view),
    description: view.manifest.description,
    capabilities: view.manifest.capabilities ?? [],
    configurationSource: view.configurationSource,
    grants: view.grants,
    storageCollections: view.storageCollections,
    author: details?.author,
    runtimeApi: details?.runtimeApi,
    history: details?.history,
    permissions: details?.permissions,
    revoked: details?.revoked,
    addedPermissions: details?.addedPermissions,
    removedPermissions: details?.removedPermissions,
    activationMs: details?.activationMs,
    diagnostics: details?.diagnostics.map(({ at, event, code }) => ({ at, event, code })),
  };
}

async function main([group, command, ...args]: string[]) {
  if (group === undefined || [group, command, ...args].includes('--help')) {
    console.log(usage);
    return;
  }
  if (group === 'account') {
    if (command === 'register') {
      console.log(JSON.stringify(await accountRegister(args)));
      return;
    }
    if (command === 'login') {
      console.log(JSON.stringify(await accountLogin(args)));
      return;
    }
    throw new Error('Unknown account command. Run hh --help for usage.');
  }
  if (group === 'status') {
    if ((command !== undefined && command !== '--json') || args.length)
      throw new Error('Usage: ' + statusUsage);
    console.log(JSON.stringify(await serviceStatus()));
    return;
  }
  if (group === 'device') {
    console.log(JSON.stringify(await deviceCommand(command, args)));
    return;
  }
  if (group === 'plugin') {
    console.log(JSON.stringify(await pluginCommand(command, args)));
    return;
  }
  if (group === 'connector') {
    console.log(JSON.stringify(await connector(command, args)));
    return;
  }
  if (group === 'update') {
    const options = pluginUpdateOptions(command === undefined ? [] : [command, ...args]);
    if (!options) throw new Error('Usage: hh update [package] [--check] [--allow=permission,...]');
    const results = await clients().chat.updatePlugins(options);
    console.log(JSON.stringify(results));
    if (results.some((item) => item.status === 'failed')) process.exitCode = 1;
    return;
  }
  if (group === 'uninstall') {
    const input = command && pluginUninstallOptions([command, ...args]);
    if (!input) throw new Error('Usage: ' + uninstallUsage);
    const { target, ...options } = input;
    console.log(JSON.stringify(await clients().chat.uninstallPlugin(target, options)));
    return;
  }
  if (group === 'install') {
    const input =
      command &&
      !/\s/.test(command) &&
      args.length <= 1 &&
      args.every((a) => a.startsWith('--allow=') && !/\s/.test(a))
        ? pluginInstallOptions(['hh', 'install', command, ...args].join(' '))
        : undefined;
    if (!input) throw new Error('Usage: hh install <package>[@version] [--allow=permission,...]');
    console.log(JSON.stringify(await clients().chat.installPlugin(input.spec, input.allow)));
    return;
  }
  if (group === 'memory' && command === 'recall') {
    console.log(JSON.stringify(await recall(args)));
    return;
  }
  let result;
  if (group === 'memory' && command === 'generate') result = await generate(args);
  else if (group === 'chat' && command === 'send') result = await send(args);
  else throw new Error('Unknown command. Run hh --help for usage.');

  console.log(JSON.stringify(result));
  if (!['accepted', 'generated', 'succeeded'].includes(result.status)) process.exitCode = 1;
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  const message =
    error instanceof GatewayClientError
      ? `${['install', 'update', 'uninstall'].includes(process.argv[2] ?? '') ? error.message + ' ' : ''}Gateway request failed (${error.status} ${error.code})${error.requestId ? ' request ' + error.requestId : ''}`
      : error instanceof Error
        ? error.message
        : 'Command failed';
  console.error(message);
  process.exitCode = 1;
});
