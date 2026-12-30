import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness, CodexDriver } from './driver-fixture.mjs';
import { sendSyntheticResponse } from './responses-fixture.mjs';

test(
  'native Codex CLI forwards Computer Use MCP app approval and resumes the same tool',
  {
    skip: process.env.HH_NATIVE_CODEX !== '1',
    timeout: 60000,
  },
  async () => {
    const root = await mkdtemp(tmpdir() + '/hh-cua-native-');
    const home = root + '/home',
      cwd = root + '/workspace';
    await mkdir(home);
    await mkdir(cwd);
    const mcp = root + '/mcp.mjs',
      calls = root + '/calls.json';
    await writeFile(
      mcp,
      `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const send=m=>process.stdout.write(JSON.stringify({...m,jsonrpc:'2.0'})+'\\n');
const pending=new Map(),decisions=[];let count=0;
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});
 if(m.method==='initialize')reply({protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'synthetic-cua',version:'1'}});
 else if(m.method==='tools/list')reply({tools:[{name:'readonly_probe',description:'Synthetic app-access test; does not use any real app',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}}]});
 else if(m.method==='tools/call'){
  const id='approval-'+(++count);pending.set(id,m.id);
  send({id,method:'elicitation/create',params:{mode:'form',message:'Allow Computer Use to use Synthetic app?',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',connector_id:'computer-use',connector_name:'Computer Use',tool_params:{app:'synthetic.app'},tool_params_display:[{name:'app',value:'Synthetic app'}],tool_name:'readonly_probe',persist:['session','always']}}});
 }else if(pending.has(m.id)){
  const action=m.result?.action??'error';decisions.push(action);
  appendFileSync(${JSON.stringify(calls)},JSON.stringify(action)+'\\n');
  send({id:pending.get(m.id),result:{content:[{type:'text',text:action==='accept'?'APPROVED_NATIVE':'DECLINED_NATIVE'}]}});pending.delete(m.id);
 }else if(m.method==='ping')reply({});
 else if(m.method && m.id!==undefined)send({id:m.id,error:{code:-32601,message:'Method not found'}});
});
`,
    );
    let sequence = 0;
    const errors = [];
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const candidates = [
          ...body.tools,
          ...(body.input ?? [])
            .filter((i) => i.type === 'tool_search_output')
            .flatMap((i) => i.tools ?? []),
        ];
        const namespace = candidates.find(
          (t) =>
            t.type === 'namespace' && t.tools?.some((child) => child.name === 'readonly_probe'),
        );
        const tool =
          namespace?.tools.find((t) => t.name === 'readonly_probe') ??
          candidates.find((t) => t.name?.includes('readonly_probe'));
        if (!tool && body.tools.some((t) => t.type === 'tool_search')) {
          const n = ++sequence;
          sendSyntheticResponse(
            res,
            {
              type: 'tool_search_call',
              id: 'search_' + n,
              call_id: 'search_' + n,
              execution: 'client',
              arguments: { query: 'cua_repl readonly_probe', limit: 3 },
            },
            'response_' + n,
          );
          return;
        }
        const outputs = (body.input ?? []).filter((i) => i.type === 'function_call_output');
        assert.ok(tool, 'MCP probe is available to the native model request');
        const n = ++sequence;
        const item =
          outputs.length < 2
            ? {
                type: 'function_call',
                id: 'fc_' + n,
                call_id: 'call_' + n,
                name: tool.name,
                ...(namespace ? { namespace: namespace.name } : {}),
                arguments: '{}',
                status: 'completed',
              }
            : {
                type: 'message',
                id: 'msg_' + n,
                status: 'completed',
                role: 'assistant',
                content: [
                  {
                    type: 'output_text',
                    text: JSON.stringify(outputs.map((i) => i.output)),
                    annotations: [],
                  },
                ],
              };
        sendSyntheticResponse(res, item, 'response_' + n);
      } catch (error) {
        errors.push(String(error));
        sendSyntheticResponse(
          res,
          {
            type: 'message',
            id: 'error',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Synthetic fixture failed', annotations: [] }],
          },
          'response_error',
        );
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await writeFile(
      home + '/config.toml',
      `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="synthetic"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n[mcp_servers.cua_repl]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(mcp)}]\n`,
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
    let run;
    try {
      for (const decision of ['allow', 'deny']) {
        const session = await h.createConversation();
        run = h.startRun(
          session.id,
          'Call the synthetic readonly probe twice. No real app access.',
        );
        let approvals = 0;
        for await (const event of run.events())
          if (event.type === 'approval.requested') {
            approvals++;
            assert.equal(event.request.details.appId, 'synthetic.app');
            assert.equal(event.request.kind, 'tool');
            h.respondApproval(run.id, event.request.id, decision);
          }
        assert.equal((await run.result).status, 'completed');
        assert.deepEqual(errors, []);
        assert.equal(approvals, 1, 'one decision is reused for the same app in this run');
        assert.match(
          (await run.result).text,
          decision === 'allow' ? /APPROVED_NATIVE/ : /DECLINED_NATIVE/,
        );
        await h.closeSession(session.id);
      }
      assert.deepEqual(
        (await readFile(calls, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
        ['accept', 'accept', 'decline', 'decline'],
      );
    } finally {
      if (run) {
        await h.interrupt(run.id).catch(() => {});
        await run.result.catch(() => {});
      }
      await h.dispose();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
