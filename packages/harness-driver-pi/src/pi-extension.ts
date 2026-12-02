// Loaded inside the selected Pi CLI. Pi supplies these imports, including in its standalone binary.
import {
  VERSION,
  SessionManager,
  createBashToolDefinition,
  type ExtensionAPI,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { realpath } from 'node:fs/promises';
import type { CustomModel, DriverPort, ModelSelection, Snapshot } from '@hh/harness-adapter/driver';
import { PiToolOutput } from './adapters/pi-tool-output.js';

export type HistoryPage = Awaited<ReturnType<NonNullable<DriverPort['readHistorySession']>>>;
export interface Bootstrap {
  models: CustomModel[];
  tools: Snapshot['tools'];
  shell: boolean;
  history?: { cwd: string; directory: string; id?: string; read?: boolean };
}

function readHistory(manager: SessionManager, id: string): HistoryPage {
  const messages: HistoryPage['messages'] = [];
  let nativeRunId: string | undefined;
  let model: ModelSelection | undefined;
  for (const entry of manager.getBranch()) {
    if (entry.type === 'model_change') model = { id: entry.modelId, provider: entry.provider };
    if (entry.type === 'custom' && entry.customType === 'harness-run') {
      if (typeof entry.data !== 'string') throw new Error('Invalid Pi run identity');
      nativeRunId = entry.data;
    }
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role === 'assistant') model = { id: message.model, provider: message.provider };
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('');
    if (text)
      messages.push({
        id: entry.id,
        role: message.role,
        text,
        createdAt: entry.timestamp,
        ...(nativeRunId ? { nativeRunId } : {}),
      });
  }
  return {
    ...(model ? { model } : {}),
    session: {
      nativeSessionId: id,
      nativeSessionVersion: id,
      title:
        manager.getSessionName() ??
        messages.find((message) => message.role === 'user')?.text ??
        'New session',
    },
    messages,
  };
}

export default async function extension(pi: ExtensionAPI) {
  const url = process.env.HH_PI_EXTENSION_URL;
  let token = process.env.HH_PI_EXTENSION_TOKEN;
  delete process.env.HH_PI_EXTENSION_URL;
  delete process.env.HH_PI_EXTENSION_TOKEN;
  if (!url || !token) throw new Error('Missing Pi driver connection');
  async function call<T>(method: string, data?: unknown): Promise<T> {
    const response = await fetch(url!, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ method, data }),
    });
    if (!response.ok) throw new Error(String(await response.json()));
    return (await response.json()) as T;
  }
  const initialized = await call<{ token: string; configuration: Bootstrap }>('bootstrap');
  token = initialized.token;
  const boot = initialized.configuration;
  if (boot.history) {
    const { cwd, directory, id } = boot.history;
    const canonical = await realpath(cwd);
    if (id === undefined) {
      const items = await SessionManager.list(cwd, directory);
      if (canonical !== cwd)
        items.push(
          ...(await SessionManager.list(canonical, directory)).filter(
            (item) => !items.some((row) => row.id === item.id),
          ),
        );
      items.sort((a, b) => b.modified.getTime() - a.modified.getTime());
      await call(
        'history',
        items.map((item) => ({
          nativeSessionId: item.id,
          nativeSessionVersion: item.id,
          title: item.name ?? item.firstMessage,
          updatedAt: item.modified.getTime(),
        })),
      );
    } else {
      const file =
        SessionManager.findById(cwd, id, directory) ??
        SessionManager.findById(canonical, id, directory);
      if (!file) {
        await call('history', null);
        await call('ready', VERSION);
        return;
      }
      const manager = SessionManager.open(file, directory);
      if (manager.getSessionId() !== id) throw new Error('Pi native session identity changed');
      if (!boot.history.read) await call('history', { file, cwd: manager.getCwd() });
      else {
        const history = readHistory(manager, id);
        // Large tool results and images remain in Pi's session file. The host only requests the transcript.
        for (let start = 0; start < history.messages.length; start += 32)
          await call('messages', history.messages.slice(start, start + 32));
        await call('history', { model: history.model, session: history.session });
      }
    }
  }
  for (const model of boot.models) {
    const key = model.apiKey ?? 'no-key-required';
    // Pi uses $$ for a literal dollar and $! for a leading literal exclamation.
    pi.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      api: model.protocol === 'responses' ? 'openai-responses' : 'openai-completions',
      apiKey: key.replaceAll('$', () => '$$').replace(/^!/, () => '$!'),
      models: [
        {
          id: model.id,
          name: model.name ?? model.id,
          reasoning: false,
          input: ['text'],
          ...(model.protocol === 'responses' &&
          new URL(model.baseUrl).origin === 'https://api.openai.com'
            ? { compat: { supportsStrictMode: true } }
            : {}),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: model.contextWindow ?? 131072,
          maxTokens: model.maxOutputTokens ?? 8192,
        },
      ],
    });
  }
  let runId: string | undefined;
  let output: PiToolOutput | undefined;
  pi.on('before_agent_start', async (_event, context) => {
    const turn = await call<{ systemPrompt: string; id: string; cancelled: boolean }>('turn').catch(
      () => undefined,
    );
    // Pi logs exceptions from hooks and continues. End this isolated child if trusted context is lost.
    if (!turn) process.exit(1);
    const { systemPrompt, id } = turn;
    runId = id;
    if (turn.cancelled) context.abort();
    pi.appendEntry('harness-run', id);
    return { systemPrompt };
  });
  pi.on('tool_call', async (event) => {
    if (!['bash', 'edit', 'write'].includes(event.toolName)) return;
    const allowed = await call<boolean>('approve', {
      runId,
      name: event.toolName,
      id: event.toolCallId,
      input: event.input,
    }).catch(() => false);
    if (!allowed) return { block: true, reason: 'The user did not approve this action.' };
  });
  for (const tool of boot.tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as ToolDefinition['parameters'],
      async execute(id, input) {
        const result = await call('tool', { runId, id, name: tool.name, input });
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });
  }
  pi.on('tool_result', async (event, ctx) => {
    const block = event.content[0];
    if (block?.type !== 'text' || !boot.tools.some((tool) => tool.name === event.toolName)) return;
    output ??= new PiToolOutput(ctx.sessionManager.getSessionFile());
    return output.truncate(event.toolName, block.text, event.isError);
  });
  pi.on('session_shutdown', async () => {
    await output?.close();
  });
  if (boot.shell) {
    pi.registerTool({
      ...createBashToolDefinition(process.cwd()),
      async execute(id, input, signal, onUpdate, ctx) {
        const env = await call<Record<string, string>>('environment', { runId });
        signal?.throwIfAborted();
        return createBashToolDefinition(ctx.cwd, {
          spawnHook: (spawn) => ({ ...spawn, env: { ...spawn.env, ...env } }),
        }).execute(id, input, signal, onUpdate, ctx);
      },
    });
  }
  await call('ready', VERSION);
}
