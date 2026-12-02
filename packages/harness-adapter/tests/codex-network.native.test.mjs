import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexDriver } from './driver-fixture.mjs';

test(
  'native Codex network profiles preserve read-only files when creating a thread',
  {
    skip: process.env.HH_NATIVE_CODEX !== '1',
    timeout: 30000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-network-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const capture = join(root, 'permissions.jsonl');
    const wrapper = join(root, 'recorder.mjs');
    await writeFile(
      wrapper,
      `import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const child=spawn('codex',process.argv.slice(2),{env:process.env,stdio:['pipe','pipe','pipe']});
child.stderr.on('data',data=>appendFileSync(${JSON.stringify(join(root, 'stderr.log'))},data));
const requests=new Map();
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.id!==undefined&&m.method)requests.set(m.id,m.method);
 child.stdin.write(line+'\\n');
});
createInterface({input:child.stdout}).on('line',line=>{
 const m=JSON.parse(line),method=requests.get(m.id);
 if(m.error)appendFileSync(${JSON.stringify(join(root, 'stderr.log'))},JSON.stringify({method,error:m.error})+'\\n');
 if(['thread/start','thread/resume'].includes(method)&&m.result){
 const {sandbox,approvalPolicy,approvalsReviewer}=m.result;
 appendFileSync(${JSON.stringify(capture)},JSON.stringify({method,sandbox,approvalPolicy,approvalsReviewer})+'\\n');
 }
 process.stdout.write(line+'\\n');
});
process.stdin.on('end',()=>child.stdin.end());
child.on('exit',code=>process.exit(code??1));
process.on('SIGTERM',()=>child.kill('SIGTERM'));
`,
    );
    for (const networkAccess of [true, false]) {
      const driver = new CodexDriver({
        cwd: root,
        command: process.execPath,
        commandArgs: [wrapper],
        env: { ...process.env, CODEX_HOME: root },
        networkAccess,
      });
      try {
        const snapshot = {
          cwd: root,
          fingerprint: 'network',
          systemPrompt: '',
          tools: [],
          permission: 'auto',
        };
        const id = await driver.create(snapshot);
        await driver.close(id);
        const entries = (await readFile(capture, 'utf8'))
          .trim()
          .split('\n')
          .map(JSON.parse)
          .slice(-1);
        assert.deepEqual(
          entries.map((x) => x.method),
          ['thread/start'],
        );
        for (const entry of entries) {
          assert.equal(entry.sandbox.type, 'readOnly');
          assert.equal(entry.sandbox.networkAccess, networkAccess);
          assert.equal(entry.approvalPolicy, 'on-request');
          assert.equal(entry.approvalsReviewer, 'auto_review');
        }
      } catch (error) {
        console.error(await readFile(join(root, 'stderr.log'), 'utf8').catch(() => 'no stderr'));
        throw error;
      } finally {
        await driver.dispose();
      }
    }
  },
);
