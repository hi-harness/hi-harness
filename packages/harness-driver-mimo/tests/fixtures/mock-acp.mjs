import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv.at(-1) !== 'acp' || process.argv.includes('--acp')) process.exit(1);
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let sessionId, bridge, pending;
let callId = 0;
async function invoke(name, args) {
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(bridge.headers.map((h) => [h.name, h.value])),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++callId,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return (await response.json()).result;
}
const catalog = process.env.MOCK_MIMO_CATALOG;
let model = catalog ? readFileSync(catalog, 'utf8') : 'native/default';
const models = ['native/other', model].map((modelId) => ({ modelId, name: modelId }));
const log = (method) => {
  const file = process.argv.includes('--trace')
    ? process.argv[process.argv.indexOf('--trace') + 1]
    : process.env.MOCK_MIMO_LOG;
  if (file) appendFileSync(file, method + '\n');
};
function stream(text) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
}
function finish(id, text) {
  stream(text);
  send({ id, result: { stopReason: 'end_turn' } });
}
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  if (method) log(method);
  switch (method) {
    case 'initialize':
      if (process.argv.includes('--empty-handshake')) return reply(null);
      return reply({
        protocolVersion: process.argv.includes('--wrong-protocol') ? 2 : 1,
        agentInfo: { name: 'OpenCode', version: '0.1.15' },
        agentCapabilities: {
          loadSession: !process.argv.includes('--no-recovery'),
          sessionCapabilities: process.argv.includes('--no-recovery') ? {} : { resume: {} },
          mcpCapabilities: { http: !process.argv.includes('--no-http') },
          promptCapabilities: { image: true, embeddedContext: true },
        },
      });
    case 'session/new':
    case 'session/load':
      if (process.env.MOCK_MIMO_AUTH === 'new') return fail(-32000, 'private-provider-error');
      sessionId = process.env.MOCK_MIMO_MISMATCH
        ? randomUUID()
        : (params.sessionId ?? randomUUID());
      bridge = params.mcpServers[0];
      return reply({
        sessionId,
        models: { currentModelId: model, availableModels: models },
        modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }] },
      });
    case 'session/set_model':
      if (!models.some((m) => m.modelId === params.modelId)) return fail(-32602, 'bad model');
      model = params.modelId;
      return reply({});
    case 'session/prompt': {
      if (params.sessionId !== sessionId) return fail(-32602, 'invalid session');
      const input = params.prompt.at(-1).text;
      if (input === 'auth') return fail(-32000, 'private-provider-error');
      if (input === 'disconnect') process.exit(1);
      const prompt = params.prompt.map((part) => part.text).join('\n');
      const scenario = prompt.match(/MIMO_(?:EMPTY|401|RECOVER)/g)?.at(-1);
      const update = (update) => send({ method: 'session/update', params: { sessionId, update } });
      if (scenario === 'MIMO_EMPTY') {
        if (input === 'MIMO_EMPTY_SPACE') stream('   ');
        if (input === 'MIMO_EMPTY_THOUGHT')
          update({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Thinking' },
          });
        update({
          sessionUpdate: 'usage_update',
          used: 0,
          size: 128000,
          cost: { amount: 0, currency: 'USD' },
        });
        return reply({
          stopReason: 'end_turn',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          _meta: {},
        });
      }
      if (scenario === 'MIMO_401')
        return send({
          id,
          error: {
            code: -32603,
            message: 'APIError',
            data: { statusCode: 401, message: 'private-provider-error' },
          },
        });
      if (input === 'cancel-empty') return reply({ stopReason: 'cancelled' });
      if (input === 'native-only' || input === 'failed-only') {
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'one',
          title: 'read',
          status: 'in_progress',
        });
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'one',
          status: input === 'native-only' ? 'completed' : 'failed',
        });
        return reply({ stopReason: 'end_turn' });
      }
      if (input === 'tool-only') {
        await invoke('increment', {});
        return reply({ stopReason: 'end_turn' });
      }
      if (input === 'wait') {
        pending = id;
        return stream('partial');
      }
      if (input === 'native-allow' || input === 'native-deny') {
        // Native policy has already made the decision. There is no permission RPC.
        const allowed = input === 'native-allow';
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'fetch',
          title: 'webfetch',
          status: allowed ? 'completed' : 'failed',
        });
        return finish(id, allowed ? 'fetched' : 'blocked');
      }
      if (input === 'native') {
        pending = id;
        return send({
          id: 'approve',
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: 'shell', kind: 'execute', title: 'bash' },
            options: [
              { kind: 'allow_once', optionId: 'once' },
              { kind: 'reject_once', optionId: 'reject' },
            ],
          },
        });
      }
      if (input === 'tool') {
        const result = await invoke('increment', {});
        return finish(id, result.isError ? 'denied' : 'executed');
      }
      const goal = prompt.match(/MIMO_GOAL (\{[^\n]+?\})/);
      if (goal) {
        const { goalId, revision } = JSON.parse(goal[1]);
        const progress = await invoke('goals_publish_progress', {
          goalId,
          kind: 'update',
          summary: 'The fixture finished the review.',
        });
        if (progress.isError) return finish(id, progress.content[0].text);
        const edit = await invoke('goals_edit', {
          goalId,
          expectedRevision: revision,
          patch: { state: 'achieved' },
        });
        if (edit.isError) return finish(id, edit.content[0].text);
        await invoke('request_output', {
          reason: 'direct_reply',
          content: { type: 'text', text: 'Review complete' },
        });
        return finish(id, 'Review complete');
      }
      return finish(
        id,
        JSON.stringify({ model, sessionId, types: params.prompt.map((b) => b.type) }),
      );
    }
    case 'session/cancel':
      return send({ id: pending, result: { stopReason: 'cancelled' } });
    case 'session/close':
      return reply({});
    default:
      if (id === 'approve') return finish(pending, result.outcome.optionId);
      if (id !== undefined) return fail(-32601, 'not supported');
  }
});
