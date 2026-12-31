import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { RuntimeModelConfiguration, RuntimeModelProtocol } from '@hi-harness/contracts';
import { GatewayClientError } from '../client.js';
import { clients, count, required, singleId, stringOption } from './common.js';
import { ask, confirm, readSecret, secret, select } from './prompt.js';

type Chat = ReturnType<typeof clients>['chat'];

// Only return public fields. The URL may include private host details.
function summary(row: RuntimeModelConfiguration) {
  const { id, revision, name, model, protocol, hasApiKey, accountProviderId } = row;
  return {
    id,
    revision,
    name,
    model,
    protocol,
    hasApiKey,
    accountProviderId,
    editable: Boolean(row.baseUrl && !accountProviderId),
  };
}

function baseUrl(value: string | undefined) {
  const url = URL.parse(required(value, '--base-url'));
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      'Expected --base-url to be an HTTP(S) URL without credentials, query or fragment',
    );
  return url.toString();
}

async function addModel(
  chat: Chat,
  name: string,
  model: string,
  protocol: RuntimeModelProtocol,
  url: string,
  apiKey?: string,
) {
  return summary(
    await chat.saveModelConfiguration({
      id: randomUUID(),
      expectedRevision: null,
      name,
      model,
      protocol,
      baseUrl: url,
      ...(apiKey && { apiKey }),
    }),
  );
}

export async function promptModel(chat: Chat, protocols: readonly RuntimeModelProtocol[]) {
  const protocol =
    protocols.length === 1
      ? protocols[0]!
      : await select('Model protocol', protocols, (value) => value);
  const name = required(await ask('Configuration name:'), 'Name');
  const url = baseUrl(await ask('Base URL:'));
  const model = required(await ask('Upstream model ID:'), 'Model ID');
  const key = await secret('API key (hidden, leave blank if not required):');
  if (!(await confirm('Save ' + name + ' (' + model + ', ' + protocol + ')?')))
    throw new Error('Model creation cancelled');
  return addModel(chat, name, model, protocol, url, key);
}

export async function modelCommand(command: string | undefined, args: string[]) {
  const { chat } = clients();
  if (command === 'list') {
    parseArgs({ args });
    return {
      scope: 'custom',
      items: (await chat.modelConfigurations()).map(summary),
      hint: 'Use hh runtime models PROFILE_ID to include native models.',
    };
  }

  const options = {
    name: stringOption,
    model: stringOption,
    'api-key-stdin': { type: 'boolean' },
  } as const;
  if (command === 'add') {
    const { values } = parseArgs({
      args,
      options: { ...options, protocol: stringOption, 'base-url': stringOption },
    });
    const { protocol } = values;
    if (protocol !== 'responses' && protocol !== 'chat-completions')
      throw new Error('Expected --protocol responses|chat-completions');
    return addModel(
      chat,
      required(values.name, '--name'),
      required(values.model, '--model'),
      protocol,
      baseUrl(values['base-url']),
      values['api-key-stdin'] ? await readSecret('API key') : undefined,
    );
  }
  if (command === 'edit') {
    const { positionals, values } = parseArgs({
      args,
      options: { ...options, revision: stringOption },
      allowPositionals: true,
    });
    const id = singleId(positionals, 'CONFIG_ID');
    if (values.name === undefined && values.model === undefined && !values['api-key-stdin'])
      throw new Error('Specify --name, --model or --api-key-stdin');
    const read = async () => (await chat.modelConfigurations()).find((item) => item.id === id);
    const row = await read();
    if (!row) throw new Error('Model configuration not found');
    if (!row.baseUrl || row.accountProviderId)
      throw new Error('This model configuration is read-only');
    if (
      values.revision !== undefined &&
      count(values.revision, '--revision', 1, Number.MAX_SAFE_INTEGER) !== row.revision
    )
      throw new Error(
        'Model revision conflict. Current revision ' + row.revision + '. Check hh model list',
      );
    try {
      return summary(
        await chat.saveModelConfiguration({
          id,
          expectedRevision: row.revision,
          name: required(values.name ?? row.name, '--name'),
          model: required(values.model ?? row.model, '--model'),
          protocol: row.protocol,
          baseUrl: row.baseUrl,
          ...(values['api-key-stdin'] && { apiKey: await readSecret('API key') }),
        }),
      );
    } catch (error) {
      if (error instanceof GatewayClientError && error.status === 409) {
        try {
          const latest = await read();
          console.error(
            latest ? 'Current model revision ' + latest.revision : 'Model no longer exists',
          );
        } catch (refreshError) {
          console.error(
            'Could not refresh model',
            refreshError instanceof GatewayClientError ? refreshError.code : '',
          );
        }
      }
      throw error;
    }
  }
  throw new Error('Expected hh model list|add|edit');
}
