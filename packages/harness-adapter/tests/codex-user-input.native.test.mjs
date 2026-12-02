import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { CodexDriver, Harness } from './driver-fixture.mjs';
import { userInputModel } from './user-input-native-fixture.mjs';

test(
  'real Codex user-input request resumes the original turn with the answer and an interleaved steer',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 45000 },
  async () => {
    const root = await mkdtemp(tmpdir() + '/hh-native-input-');
    const model = await userInputModel(root);
    const h = new Harness(
      new CodexDriver({
        cwd: root,
        env: { ...process.env, CODEX_HOME: model.home },
        model: 'fixture',
        modelProvider: 'fixture',
        timeoutMs: 20000,
      }),
    );
    let run;
    try {
      const session = await h.createConversation();
      run = h.startRun(session.id, '询问项目汇总频率');
      let request;
      for await (const event of run.events()) {
        if (event.type === 'user-input.requested') {
          request = event.request;
          assert.equal((await h.steer(run.id, '只关注项目甲 USER_INPUT_STEER')).status, 'accepted');
          h.respondUserInput(run.id, request.id, {
            frequency: { answers: ['每周一次 USER_INPUT_ANSWER'] },
          });
        }
      }
      assert.ok(request, 'native request must reach the host');
      assert.equal((await run.result).status, 'completed');
      assert.match((await run.result).text, /USER_INPUT_ANSWER/);
      assert.ok(JSON.stringify(model.received.at(-1).input).includes('USER_INPUT_STEER'));
      assert.deepEqual(model.errors, []);
    } finally {
      if (run) {
        try {
          await h.interrupt(run.id);
        } catch {}
        await run.result.catch(() => {});
      }
      await h.dispose();
      await model.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
