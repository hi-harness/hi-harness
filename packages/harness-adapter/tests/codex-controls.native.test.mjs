import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sendSyntheticResponse } from './responses-fixture.mjs';
const { Harness, CodexDriver } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

async function fixture(name, route, exercise) {
  const evidence = process.env.HH_EVIDENCE_DIR ? resolve(process.env.HH_EVIDENCE_DIR) : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  const root = await mkdtemp((evidence ?? tmpdir()) + '/hh-codex-' + name + '-');
  const home = root + '/home',
    cwd = root + '/workspace';
  await mkdir(home);
  await mkdir(cwd);
  let requests = 0;
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      await route({ body, response, sequence: ++requests, cwd });
    } catch (error) {
      errors.push(error);
      response.writeHead(500);
      response.end('Synthetic fixture failed');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await writeFile(
    home + '/config.toml',
    `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="synthetic"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`,
  );
  const h = new Harness(
    new CodexDriver({
      cwd,
      env: { ...process.env, CODEX_HOME: home },
      model: 'fixture',
      modelProvider: 'fixture',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      timeoutMs: 15000,
    }),
  );
  let passed = false,
    session,
    run;
  try {
    session = await h.createConversation();
    run = h.startRun(session.id, 'Synthetic native control acceptance: ' + name);
    await exercise({ h, run, cwd });
    assert.deepEqual(errors, []);
    await h.closeSession(session.id);
    passed = true;
  } finally {
    try {
      if (run) {
        try {
          await h.interrupt(run.id);
        } catch {
          /* Already settled. */
        }
        await run.result.catch(() => {});
      }
      await h.dispose();
    } finally {
      server.closeAllConnections();
    }
    await new Promise((r) => server.close(r));
    if (evidence)
      await writeFile(
        root + '/review.json',
        JSON.stringify(
          {
            scenario: name,
            model: 'synthetic Responses fixture',
            automatedChecksPassed: passed,
            uiReviewed: false,
            home,
            cwd,
            session,
            run: run ? await run.accepted.catch(() => null) : undefined,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    else await rm(root, { recursive: true, force: true });
  }
}
const functionCall = (name, args) => ({
  type: 'function_call',
  id: 'fc_one',
  call_id: 'call_one',
  name,
  arguments: JSON.stringify(args),
  status: 'completed',
});
const answer = (text) => ({
  type: 'message',
  id: 'answer',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

for (const kind of ['command', 'file-change'])
  for (const decision of ['allow', 'deny'])
    test(
      `native Codex ${kind} ${decision}: original approval resumes once and file effects match decision`,
      { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 30000 },
      async () => {
        const marker = randomUUID();
        await fixture(
          kind + '-' + decision,
          ({ body, response, sequence, cwd }) => {
            assert.ok(body.tools.some((tool) => tool.name === 'exec_command'));
            if (sequence === 1) {
              const cmd =
                kind === 'command'
                  ? `printf '%s\\n' '${marker}' >> '${cwd}/effect.txt'`
                  : `apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: effect.txt\n+${marker}\n*** End Patch\nPATCH`;
              sendSyntheticResponse(
                response,
                functionCall('exec_command', {
                  cmd,
                  workdir: cwd,
                  ...(kind === 'command'
                    ? {
                        sandbox_permissions: 'require_escalated',
                        justification: 'Synthetic local file acceptance',
                      }
                    : {}),
                }),
                'request-one',
              );
            } else {
              assert.equal(
                sequence,
                2,
                'approval must continue the original tool, not start another tool call',
              );
              assert.ok(body.input.some((item) => item.type === 'function_call_output'));
              sendSyntheticResponse(
                response,
                answer('Native ' + kind + ' ' + decision + ' finished.'),
                'request-two',
              );
            }
          },
          async ({ h, run, cwd }) => {
            const receipt = await run.accepted;
            let approvals = 0;
            const events = [];
            for await (const event of run.events()) {
              events.push(event);
              if (event.type === 'approval.requested') {
                approvals++;
                assert.equal(event.request.source, 'native');
                assert.equal(event.request.kind, kind);
                assert.equal(event.request.scope, 'run');
                assert.equal(event.request.continuation, 'same-run');
                if (kind === 'file-change') {
                  assert.equal(event.request.details.changes.length, 1);
                  assert.equal(event.request.details.changes[0].path, cwd + '/effect.txt');
                  assert.ok(event.request.details.changes[0].diff.includes(marker));
                }
                await assert.rejects(readFile(cwd + '/effect.txt'), { code: 'ENOENT' });
                h.respondApproval(run.id, event.request.id, decision);
                assert.throws(
                  () => h.respondApproval(run.id, event.request.id, decision),
                  /already answered/,
                );
              }
            }
            const result = await run.result;
            assert.equal(result.status, 'completed');
            assert.equal(result.nativeId, receipt.nativeRunId);
            assert.equal(approvals, 1);
            assert.equal(events.filter((event) => event.type === 'tool.completed').length, 1);
            if (decision === 'allow')
              assert.equal(await readFile(cwd + '/effect.txt', 'utf8'), marker + '\n');
            else await assert.rejects(readFile(cwd + '/effect.txt'), { code: 'ENOENT' });
          },
        );
      },
    );

for (const action of ['interrupt', 'steer'])
  test(
    `native Codex ${action} by SDK Run ID retains exact native turn identity`,
    { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 30000 },
    async () => {
      const arrived = Promise.withResolvers();
      let release;
      await fixture(
        action,
        async ({ body, response, sequence }) => {
          if (sequence === 1) {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.write(': waiting for native control\n\n');
            release = () => {
              // Finish the first model stream after steering; native consumes the newly queued input.
              response.end(
                'event: response.completed\ndata: {"type":"response.completed","response":{"id":"first","status":"completed","output":[]}}\n\n',
              );
            };
            arrived.resolve();
          } else {
            assert.equal(action, 'steer');
            assert.equal(sequence, 2);
            assert.ok(JSON.stringify(body.input).includes('NEW_REQUIREMENT_471'));
            sendSyntheticResponse(
              response,
              answer('NEW_REQUIREMENT_471 received in the same turn.'),
              'steered',
            );
          }
        },
        async ({ h, run }) => {
          const receipt = await run.accepted;
          await arrived.promise;
          assert.deepEqual(
            await h[action](run.id, ...(action === 'steer' ? ['NEW_REQUIREMENT_471'] : [])),
            { status: 'accepted' },
          );
          if (action === 'steer') release();
          const result = await run.result;
          assert.equal(result.nativeId, receipt.nativeRunId);
          assert.equal(result.status, action === 'interrupt' ? 'cancelled' : 'completed');
          if (action === 'steer')
            assert.equal(result.text, 'NEW_REQUIREMENT_471 received in the same turn.');
        },
      );
    },
  );
