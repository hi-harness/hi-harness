import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sendSyntheticResponse } from '../../../packages/harness-adapter/tests/responses-fixture.mjs';

// Run the same native driver and product tools against a scripted loopback provider.
export async function startFixture(testCase) {
  let sequence = 0;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/responses');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { input, tools } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const step = ++sequence;
      let item;
      if (step <= 2) {
        const name = step === 1 ? 'events_search' : 'request_output';
        assert.ok(
          tools.some((tool) => tool.name === name),
          'Missing Main tool: ' + name,
        );
        const searchOutput = input.find(
          (row) => row.call_id === 'call_1' && row.type === 'function_call_output',
        );
        if (step === 2) {
          assert.ok(searchOutput, 'The native model did not receive the search result');
          const evidence = JSON.stringify(searchOutput);
          assert.ok(
            evidence.includes(testCase.distractor),
            'Expected the similar project in search',
          );
          if (testCase.kind === 'present')
            assert.ok(
              evidence.includes(testCase.expected),
              'Expected the requested project in search',
            );
        }
        item = {
          type: 'function_call',
          id: 'fc_' + step,
          call_id: 'call_' + step,
          name,
          arguments: JSON.stringify(
            step === 1
              ? { query: testCase.searchQuery }
              : {
                  reason: 'direct_reply',
                  content: { type: 'text', text: testCase.expected },
                },
          ),
          status: 'completed',
        };
      } else {
        item = {
          type: 'message',
          id: 'msg_' + step,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
        };
      }
      sendSyntheticResponse(response, item, 'resp_' + step);
    } catch (error) {
      console.error('Fixture request failed:', error.message);
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((listen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', listen);
  });
  return {
    provider: {
      protocol: 'responses',
      model: 'eval-fixture',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      apiKey: 'synthetic-fixture',
    },
    close: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      }),
  };
}
