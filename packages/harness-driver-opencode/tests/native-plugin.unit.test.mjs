import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { NativeExtensionHost } from '@hh/harness-adapter';
import { createOpenCodePlugin } from '@hh/harness-driver-opencode';

test('native lifecycle hook retains its session resources until completion', async () => {
  let finish;
  const host = new NativeExtensionHost({
    id: 'hook',
    version: '1',
    hooks: {
      'run.before': () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    },
  });
  const pending = host.hook('run.before', 'session');
  assert.throws(() => host.releaseSession('session'), /in use/);
  assert.throws(() => host.dispose(), /in use/);
  finish();
  await pending;
  host.releaseSession('session');
  host.dispose();
});
const extension = (execute = async (input) => input) => ({
  id: 'test',
  version: '1',
  systemPrompt: 'SYSTEM_MARKER',
  tools: [
    {
      name: 'probe',
      description: 'probe',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' }, optional: { type: 'integer', minimum: 0 } },
        required: ['value'],
        additionalProperties: false,
      },
      execute,
    },
  ],
});
test('OpenCode plugin preserves optional arguments and native callback identities', async () => {
  let received;
  const hooks = [];
  const ext = extension(async (input, context) => {
    received = context;
    return input;
  });
  ext.hooks = {
    'tool.before': async (e) => hooks.push(e.name),
    'tool.after': async (e) => hooks.push(e.name),
  };
  const plugin = await createOpenCodePlugin({ extension: ext })();
  assert.equal(plugin.tool.probe.args.optional.isOptional(), true);
  assert.equal(
    await plugin.tool.probe.execute(
      { value: 'a' },
      { sessionID: 'ses_native', callID: 'native_call' },
    ),
    '{"value":"a"}',
  );
  assert.deepEqual(received, { sessionId: 'ses_native', callId: 'native_call' });
  assert.deepEqual(hooks, ['tool.before', 'tool.after']);
  await assert.rejects(
    plugin.tool.probe.execute({ value: 'a' }, { sessionID: 'ses_native' }),
    /identity/,
  );
});
test('OpenCode plugin rejects unsupported schema and hook scopes before initialization', () => {
  const ext = extension();
  ext.tools[0].inputSchema.properties.value.format = 'unrecognized-format';
  assert.throws(() => createOpenCodePlugin({ extension: ext }), /format/);
  assert.throws(
    () =>
      createOpenCodePlugin({
        extension: { ...extension(), hooks: { 'session.before': async () => {} } },
      }),
    /cannot intercept/,
  );
});
test('OpenCode exposes the recursive JSON value used by the output tool', async () => {
  const ext = extension();
  const ref = { $ref: '#/$defs/data' };
  ext.tools[0].inputSchema = {
    type: 'object',
    properties: { data: ref },
    required: ['data'],
    additionalProperties: false,
    $defs: {
      data: {
        anyOf: [
          { type: 'string' },
          { type: 'array', items: ref },
          {
            type: 'object',
            propertyNames: { type: 'string' },
            additionalProperties: ref,
          },
        ],
      },
    },
  };
  const { tool } = await createOpenCodePlugin({ extension: ext })();
  const data = { nested: ['one', { two: 'three' }] };
  assert.deepEqual(tool.probe.args.data.parse(data), data);
  assert.throws(() => tool.probe.args.data.parse({ nested: [false] }));
});
test('OpenCode exposes product-style parameters and validates the original schema', async () => {
  const ext = extension();
  ext.tools[0].inputSchema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: {
      due: { type: 'string', format: 'date' },
      weight: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
      selection: {
        anyOf: [
          { type: 'string', const: 'all' },
          { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2, uniqueItems: true },
        ],
        default: 'all',
      },
      patch: {
        type: 'object',
        properties: { email: { type: 'string', format: 'email' } },
        additionalProperties: false,
        minProperties: 1,
      },
    },
    additionalProperties: false,
  };
  const plugin = await createOpenCodePlugin({ extension: ext })();
  assert.equal(plugin.tool.probe.args.due.unwrap().meta().format, 'date');
  assert.equal(plugin.tool.probe.args.weight.safeParse(0).success, false);
  assert.equal(plugin.tool.probe.args.weight.safeParse(0.5).success, true);
  const tool = plugin.tool.probe;
  const published = z.toJSONSchema(z.object(tool.args));
  assert.equal(published.properties.selection.default, 'all');
  assert.equal(published.properties.selection.anyOf[1].uniqueItems, true);
  assert.equal(published.properties.patch.minProperties, 1);
  const sessionID = 'ses_schema';
  await assert.rejects(
    tool.execute({ selection: ['a', 'a'] }, { sessionID, callID: 'duplicate' }),
    /Invalid tool input/,
  );
  await assert.rejects(
    tool.execute({ patch: {} }, { sessionID, callID: 'empty' }),
    /Invalid tool input/,
  );
  await assert.rejects(
    tool.execute({ patch: { email: 'invalid' } }, { sessionID, callID: 'email' }),
    /Invalid tool input/,
  );
  assert.equal(
    await tool.execute({ selection: 'all' }, { sessionID, callID: 'valid' }),
    '{"selection":"all"}',
  );
  await plugin.dispose();
});
test('OpenCode plugin appends system section once and maps observed lifecycle events', async () => {
  const events = [];
  const ext = extension();
  ext.hooks = Object.fromEntries(
    ['session.after', 'run.before', 'run.after'].map((name) => [
      name,
      async (e) => events.push(e.name),
    ]),
  );
  const plugin = await createOpenCodePlugin({ extension: ext })();
  const output = { system: ['Native foundation'] };
  await plugin['experimental.chat.system.transform']({ sessionID: 'ses' }, output);
  await plugin['experimental.chat.system.transform']({ sessionID: 'ses' }, output);
  assert.deepEqual(output.system, ['Native foundation', 'SYSTEM_MARKER']);
  await plugin.event({ event: { type: 'session.created', properties: { info: { id: 'ses' } } } });
  await plugin['chat.message']({ sessionID: 'ses' });
  await plugin.event({ event: { type: 'session.idle', properties: { sessionID: 'ses' } } });
  assert.deepEqual(events, ['session.after', 'run.before', 'run.after']);
  await plugin.dispose();
  await assert.rejects(
    plugin.tool.probe.execute({ value: 'a' }, { sessionID: 'ses', callID: 'call' }),
    /disposed/,
  );
});
test('OpenCode factory freezes source definitions before native loading', async () => {
  const source = extension();
  const create = createOpenCodePlugin({ extension: source });
  source.systemPrompt = 'mutated';
  source.tools[0].execute = async () => 'mutated';
  source.tools[0].inputSchema.properties.value.type = 'number';
  const plugin = await create();
  const output = { system: [] };
  await plugin['experimental.chat.system.transform']({ sessionID: 'ses' }, output);
  assert.deepEqual(output.system, ['SYSTEM_MARKER']);
  assert.equal(
    await plugin.tool.probe.execute({ value: 'original' }, { sessionID: 'ses', callID: 'call' }),
    '{"value":"original"}',
  );
});
