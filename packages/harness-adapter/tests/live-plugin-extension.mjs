import { appendFile, readFile, mkdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

// Test-only receipts. The SDK itself does not persist product hooks or tool effects.
export function liveExtension(harness) {
  const root = process.env.HH_LIVE_AUDIT_DIR;
  const token = process.env.HH_LIVE_SYSTEM_TOKEN;
  if (!root || !token) throw new Error('Synthetic live proof configuration required');
  const file = (id) => root + '/' + createHash('sha256').update(id).digest('hex') + '.jsonl';
  const record = async (id, value) => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await appendFile(file(id), JSON.stringify(value) + '\n', { mode: 0o600 });
  };
  const rows = async (id) => (await readFile(file(id), 'utf8')).trim().split('\n').map(JSON.parse);
  const names = [
    'session.after',
    ...(harness === 'codex' ? ['run.before'] : []),
    'run.after',
    'tool.before',
    'tool.after',
  ];
  return {
    id: 'live-native-plugin',
    version: '1',
    systemPrompt: `Synthetic SDK plugin acceptance. Do not inspect files or use built-in tools. For a read request call read_goal exactly once with {"goalId":"demo"}, parse its JSON receipt, then return only JSON {"marker":<the receipt marker UUID>,"systemToken":"${token}"}. The marker is the UUID value, never the whole receipt string. For an audit request call hook_receipts exactly once and return that tool's JSON object unchanged. Never invent receipts.`,
    tools: [
      {
        name: 'read_goal',
        description: 'Read a synthetic goal and generate an unpredictable receipt.',
        inputSchema: {
          type: 'object',
          properties: { goalId: { type: 'string', enum: ['demo'] } },
          required: ['goalId'],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const marker = randomUUID();
          await record(context.sessionId, {
            type: 'execute',
            tool: 'read_goal',
            ...context,
            marker,
          });
          return { id: input.goalId, marker };
        },
      },
      {
        name: 'hook_receipts',
        description: 'Read actual SDK hook receipts for this native session.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_, context) => {
          await record(context.sessionId, { type: 'execute', tool: 'hook_receipts', ...context });
          const recorded = await rows(context.sessionId);
          const hooks = recorded.filter((row) => row.type === 'hook');
          if (hooks.some((hook) => hook.sessionId !== context.sessionId))
            throw new Error('Synthetic hook receipt identity mismatch');
          return {
            sessionId: context.sessionId,
            origins: [...new Set(hooks.map((hook) => hook.origin))],
            hooks: hooks.map((hook) => hook.name),
          };
        },
      },
    ],
    hooks: Object.fromEntries(
      names.map((name) => [
        name,
        async (event) => record(event.sessionId, { type: 'hook', ...event }),
      ]),
    ),
  };
}
