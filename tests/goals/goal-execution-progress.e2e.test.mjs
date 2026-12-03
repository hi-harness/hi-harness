import { piInstallations } from '../fixtures/pi-cli.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createGatewayClient, createChatClient } from '../../packages/client-sdk/dist/index.js';

function nextModelOutput(messages) {
  const reply = messages.filter((message) => message.role === 'tool').at(-1);
  if (!reply) return { name: 'tasks_list', args: { scope: 'current', state: 'open' } };
  if (reply.tool_call_id === 'read_tasks') {
    const result = JSON.parse(reply.content);
    const [task] = result.items;
    return {
      name: 'goals_publish_progress',
      args: {
        goalId: task.goalId,
        summary: '发布还有一项待办',
        content: task.title + '：' + task.description,
      },
    };
  }
  assert.equal(reply.tool_call_id, 'publish_progress');
  assert.equal(JSON.parse(reply.content).status, 'created');
  return { text: '进展已发布。' };
}
function streamModel(res, model, output) {
  const tool = output.name;
  const id = tool === 'tasks_list' ? 'read_tasks' : 'publish_progress';
  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id,
            type: 'function',
            function: { name: tool, arguments: JSON.stringify(output.args) },
          },
        ],
      }
    : { content: output.text };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [value, reason] of [
    [{ role: 'assistant' }, null],
    [delta, null],
    [{}, tool ? 'tool_calls' : 'stop'],
  ]) {
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'cmpl-fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta: value, finish_reason: reason }],
        }) +
        '\n\n',
    );
  }
  res.end('data: [DONE]\n\n');
}

test(
  'the Goal progress page shows the outstanding task reported by an executed Goal session',
  { timeout: 18000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-goal-progress-'));
    let service;
    const provider = createServer(async (req, res) => {
      try {
        assert.equal(req.url, '/v1/chat/completions');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { model, messages } = JSON.parse(Buffer.concat(chunks));
        streamModel(res, model, nextModelOutput(messages));
      } catch (error) {
        res.writeHead(400);
        res.end(String(error));
      }
    });
    await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await service?.stop();
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    const runtimeConfigPath = join(root, 'runtime.json');
    await writeFile(
      runtimeConfigPath,
      JSON.stringify({ profiles: [{ kind: 'pi', profileId: 'pi', cwd: root }] }),
    );
    const token = randomUUID();
    service = await startRuntimeService(
      readConfig(
        {},
        {
          version: 1,
          logLevel: 'silent',
          storage: { dataRoot: root },
          gateway: { port: 0 },
          accounts: [{ tenantId: 'test', accountId: 'owner', token }],
          runtimeConfigPath,
          models: {
            providers: {
              local: {
                protocol: 'chat-completions',
                model: 'release-reader',
                baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
                apiKey: 'fixture',
              },
            },
          },
        },
      ),
      { harnessInstallations: piInstallations },
    );
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    const chat = createChatClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
    const goal = await chat.followGoal({
      title: 'Release readiness',
      description: 'Keep track of the work before release.',
    });
    const title = 'Review candidate ' + randomUUID().slice(0, 8);
    const description = 'Sign off on the packaging manifest';
    await chat.createTask(goal.goalId, {
      worker: 'human',
      title,
      description,
      doneWhen: [],
      dependsOn: [],
    });
    const conversation = await chat.goalConversation(goal.goalId, 'pi');
    await chat.selectRuntime(conversation.conversationId, {
      profileId: 'pi',
      model: { provider: 'hh-local', id: 'release-reader' },
      permission: 'ask',
    });
    await chat.send(
      conversation.conversationId,
      'Read the open tasks for this Goal and publish a progress update with the remaining work.',
      'report',
    );
    await t.waitFor(
      async () => {
        const view = await chat.get(conversation.conversationId);
        assert.equal(view.status, 'succeeded', JSON.stringify(view.runs.at(-1)));
        assert.ok(
          view.messages.some(
            (message) => message.role === 'assistant' && message.text === '进展已发布。',
          ),
        );
      },
      { timeout: 12000, interval: 35 },
    );
    const { items } = await chat.progress(goal.goalId);
    assert.deepEqual(
      items.map((item) => [item.summary, item.content, item.subject.id, item.actor.type]),
      [['发布还有一项待办', title + '：' + description, goal.goalId, 'agent']],
    );
    assert.equal((await chat.run(conversation.conversationId, items[0].runId)).status, 'succeeded');
  },
);
