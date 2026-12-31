import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  channelIdentitySchema,
  type ChannelConnectionView,
  type ChannelPresentation,
} from '@hi-harness/contracts';
import { GatewayClientError } from '../client.js';
import { clients, count, recordId, required, singleId, stringOption } from './common.js';
import { interactive, select } from './prompt.js';

export const connectionUsage = `  hh connection list
  hh connection discover [--search TEXT] [--cursor CURSOR]
  hh connection add PLUGIN_ID APPLICATION_ID [--name NAME]
  hh connection connect CONNECTION_ID [--choice ID] [--no-open]
  hh connection status CONNECTION_ID [--flow FLOW_ID]
  hh connection disconnect CONNECTION_ID
  hh connection webhook-url CONNECTION_ID --reveal
  hh event list [--limit N] [--cursor CURSOR]
  hh event show EVENT_ID`;

type Chat = ReturnType<typeof clients>['chat'];

function setupRequired(presentation: ChannelPresentation) {
  if (presentation.nativeOnly) return 'Use the desktop app to manage this connection.';
  if (presentation.deviceCapability)
    return 'Grant ' + presentation.deviceCapability + ' permission in the desktop app.';
  if (presentation.setupBeforeConnect) return 'Complete connection settings in the desktop app.';
}

function summary(item: ChannelConnectionView) {
  return {
    connectionId: item.connectionId,
    pluginId: item.pluginId,
    applicationId: item.applicationId,
    name: item.identity?.name ?? item.presentation.name,
    state: item.state,
    account: item.account,
    lastError: item.lastError,
    missingPermissionSources: item.missingPermissionSources,
    preparation: item.preparation,
    sourcePolling: item.sourcePolling,
    sourceLatestEventAt: item.sourceLatestEventAt,
    canCopyIngressUrl: item.canCopyIngressUrl,
    sharedAuthorizationAgentIds: item.sharedAuthorizationAgentIds,
    setupRequired: item.state !== 'connected' ? setupRequired(item.presentation) : undefined,
  };
}

async function connection(chat: Chat, id: string) {
  const item = (await chat.connections()).find((item) => item.connectionId === id);
  if (!item) throw new Error('Unknown connection. Check hh connection list.');
  return summary(item);
}

function showAuthorization(address: string, open: boolean) {
  const url = URL.parse(address);
  if (
    !url ||
    url.username ||
    url.password ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new Error('Unsupported authorization URL. Check the connection in the desktop app.');

  console.error('Authorize this connection in your browser: ' + url.href);
  if (!open) return;
  const windows = process.platform === 'win32';
  const command = windows ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = windows ? ['url.dll,FileProtocolHandler', url.href] : [url.href];
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('HH_')),
  );
  const child = spawn(command, args, { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.once('error', () => console.error('Could not launch a browser. Open the URL above.'));
  child.unref();
}

async function connect(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { choice: stringOption, 'no-open': { type: 'boolean' } },
  });
  const id = singleId(positionals, 'CONNECTION_ID');
  const choice = values.choice === undefined ? undefined : required(values.choice, '--choice');
  const { chat } = clients();
  const item = await connection(chat, id);
  if (item.state === 'connected' && !item.missingPermissionSources?.length)
    return { ...item, status: 'connected' };
  if (item.setupRequired) throw new Error(item.setupRequired);

  let result = await chat.connectChannel(id, choice);
  if (result.status === 'choose' && interactive()) {
    const selection = await select(result.label, result.choices, (choice) => choice.label);
    result = await chat.connectChannel(id, selection.id);
  }
  if (result.status === 'choose') return { connectionId: id, ...result };
  if (result.status === 'connected')
    return { ...(await connection(chat, id)), status: result.status };

  // The service owns completion and initial sync. Never log the authorization
  // link in JSON or cancel the flow when the user leaves the terminal.
  const { flowId, expiresAt, authorizationUrl } = result.flow;
  const receipt = { connectionId: id, status: result.status, flowId, expiresAt };
  if (!interactive()) return receipt;
  console.error(JSON.stringify(receipt));
  showAuthorization(authorizationUrl, !values['no-open']);
  const deadline = Date.parse(expiresAt);
  while (Date.now() < deadline) {
    const { status } = await chat.channelAuthorization(flowId);
    if (status === 'ready') return { ...(await connection(chat, id)), flowId, status };
    if (status === 'continue')
      return { connectionId: id, flowId, status, next: 'Run hh connection connect again.' };
    if (status !== 'pending')
      throw new Error('Authorization ' + status + '. Check hh connection status.');
    await delay(1500);
  }
  throw new Error('Authorization wait timed out. Check hh connection status with --flow.');
}

async function eventCommand(command: string | undefined, args: string[]) {
  if (command === 'show') {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    return clients().ingestion.event(singleId(positionals, 'EVENT_ID'));
  }
  if (command === 'list') {
    const { values } = parseArgs({ args, options: { limit: stringOption, cursor: stringOption } });
    const { items, nextCursor } = await clients().ingestion.events({
      limit: count(values.limit ?? '20', '--limit', 1, 200),
      ...(values.cursor ? { cursor: values.cursor } : {}),
    });
    return {
      items: items.map(({ eventId, received: { event, receive_timestamp } }) => ({
        eventId,
        app: event.client.app,
        connectionId: event.client.detail.connection_id,
        pluginId: event.client.detail.plugin_id,
        name: event.client.detail.app_name,
        timestamp: event.timestamp,
        receivedAt: receive_timestamp,
      })),
      nextCursor,
    };
  }
  throw new Error('Unknown event command. Run hh --help for usage.');
}

export async function connectionCommand(
  group: 'connection' | 'event',
  command: string | undefined,
  args: string[],
): Promise<unknown> {
  if (group === 'event') return eventCommand(command, args);
  if (command === 'list') {
    parseArgs({ args });
    return { items: (await clients().chat.connections()).map(summary) };
  }
  if (command === 'discover') {
    const { values } = parseArgs({ args, options: { search: stringOption, cursor: stringOption } });
    const { applications, categories, unavailable, nextCursor } =
      await clients().chat.channelApplications({
        logos: 'deferred',
        ...(values.search ? { search: values.search } : {}),
        ...(values.cursor ? { cursor: values.cursor } : {}),
      });
    return {
      items: applications.map(({ pluginId, applicationId, presentation }) => ({
        pluginId,
        applicationId,
        name: presentation.name,
        summary: presentation.summary,
        userCreated: presentation.userCreated,
        setupRequired: setupRequired(presentation),
      })),
      categories,
      unavailable,
      nextCursor,
    };
  }
  if (command === 'add') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { name: stringOption },
    });
    if (positionals.length !== 2) throw new Error('Expected PLUGIN_ID and APPLICATION_ID');
    const pluginId = required(positionals[0], 'PLUGIN_ID');
    const applicationId = required(positionals[1], 'APPLICATION_ID');
    const identity = channelIdentitySchema
      .optional()
      .safeParse(values.name === undefined ? undefined : { name: values.name });
    if (!identity.success) throw new Error('--name must contain 1 to 80 printable characters');
    try {
      return await clients().chat.addChannel({ pluginId, applicationId }, identity.data);
    } catch (error) {
      if (!(error instanceof GatewayClientError) || error.code !== 'invalid_input') throw error;
      throw new Error(
        'Check IDs in hh connection discover. Pass --name only when userCreated is true ' +
          `(${error.status} ${error.code})` +
          (error.requestId ? ' request ' + error.requestId : ''),
        { cause: error },
      );
    }
  }
  if (command === 'connect') return connect(args);
  if (command === 'status') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { flow: stringOption },
    });
    const id = singleId(positionals, 'CONNECTION_ID');
    const { chat } = clients();
    if (values.flow === undefined) return connection(chat, id);
    const flowId = recordId(values.flow, '--flow');
    const { status } = await chat.channelAuthorization(flowId);
    return { ...(await connection(chat, id)), flow: { flowId, status } };
  }
  if (command === 'disconnect') {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    const connectionId = singleId(positionals, 'CONNECTION_ID');
    // Disconnect only this assistant. The SDK default revokes shared grants.
    await clients().chat.disconnectChannel(connectionId, true);
    return { connectionId, state: 'disconnected' };
  }
  if (command === 'webhook-url') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { reveal: { type: 'boolean' } },
    });
    const id = singleId(positionals, 'CONNECTION_ID');
    if (!values.reveal)
      throw new Error('The receiving URL contains a secret. Pass --reveal to show it.');
    const { chat } = clients();
    if (!(await connection(chat, id)).canCopyIngressUrl)
      throw new Error('No receiving URL available for this connection.');
    return chat.channelIngressUrl(id);
  }
  throw new Error('Unknown connection command. Run hh --help for usage.');
}
