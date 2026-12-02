import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { sendSyntheticResponse } from './responses-fixture.mjs';

/** Only the model output is synthetic. A real Codex process owns the pending tool request. */
export async function userInputModel(root) {
  const home = root + '/codex-home';
  await mkdir(home, { recursive: true });
  const received = [];
  const errors = [];
  const questions = [
    {
      id: 'frequency',
      header: '汇总频率',
      question: '你希望多久收到一次项目进展汇总？',
      options: [
        { label: '每天一次', description: '每天汇总最新进展' },
        { label: '每周一次', description: '每周集中汇总' },
        { label: '有重要变化时', description: '出现重要变化再汇总' },
      ],
    },
  ];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push(body);
      const output = body.input.filter((item) => item.type === 'function_call_output').at(-1);
      const id = randomUUID();
      if (!output) {
        if (!body.tools.some((tool) => tool.name === 'request_user_input'))
          throw Error('Native question tool not enabled');
        sendSyntheticResponse(
          res,
          {
            type: 'function_call',
            id: 'fc_' + id,
            call_id: 'call_' + id,
            name: 'request_user_input',
            arguments: JSON.stringify({ questions }),
          },
          id,
        );
      } else {
        const text = '已收到你的回答：' + output.output + '\n中途聊天也已进入本轮上下文。';
        sendSyntheticResponse(
          res,
          {
            type: 'message',
            id: 'msg_' + id,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
          id,
        );
      }
    } catch (error) {
      errors.push(error.message);
      res.writeHead(500);
      res.end('Synthetic model failed');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await writeFile(
    home + '/config.toml',
    `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Question acceptance model"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`,
  );
  return {
    home,
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    received,
    errors,
    questions,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
