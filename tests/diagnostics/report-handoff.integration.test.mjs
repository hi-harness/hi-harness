import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after } from 'node:test';
import { createDesktopDiagnosticReports } from '../../apps/runtime-service/dist/bootstrap/desktop-diagnostic-reports.js';

const owner = {
  scope: { tenantId: 'test', accountId: 'alice', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'diagnostic-test',
  traceId: 'diagnostic-test',
};
const report = () => ({
  id: randomUUID(),
  deviceId: randomUUID(),
  formatVersion: 1,
  encoding: 'json',
  kind: 'runtime_exit',
  capturedAt: new Date().toISOString(),
  os: { release: '24.1', arch: 'arm64', name: 'macOS', version: 'Sequoia 15.1' },
  payload: { build: { version: '1.0.1' }, selectedRuntime: 'codex' },
});
const directories = [];
after(async () => {
  await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'hh-diagnostic-receiver-'));
  directories.push(path);
  return path;
}
async function until(predicate) {
  const deadline = Date.now() + 4_000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, '等待诊断交付超时');
    await delay(10);
  }
}
async function receipts(dir) {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  return Promise.all(
    names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8'))),
  );
}

test('接收回执可跨重启；重复提交及并发详情升级沿用报告 ID，非幂等通知只尝试一次', async (t) => {
  const dir = await directory();
  const original = report();
  const details = {
    ...original,
    payload: { ...original.payload, nodeReport: { stack: 'synthetic' } },
  };
  const files = [];
  let notifications = 0;
  let notificationStateAtSend;
  const firstUpload = Promise.withResolvers();
  const reporter = {
    async upload(_context, entry) {
      files.push(entry);
      if (files.length === 1) await firstUpload.promise;
    },
    async prepareNotification() {
      return async () => {
        notificationStateAtSend = (await receipts(dir))[0].notification;
        notifications++;
        throw new Error('unknown_outcome');
      };
    },
  };
  let service = await createDesktopDiagnosticReports(dir, reporter);
  assert.deepEqual(await service.accept(owner, original), { reportId: original.id });
  await service.close();
  assert.equal((await receipts(dir))[0].file, 'pending');
  service = await createDesktopDiagnosticReports(dir, reporter);
  t.after(() => service.close());
  await until(() => files.length === 1 && notifications === 1);
  await Promise.all([
    service.accept(owner, details),
    service.accept(owner, details),
    service.accept(owner, original),
  ]);
  firstUpload.resolve();
  await until(async () => (await receipts(dir))[0].notification === 'failed');
  await service.close();
  service = await createDesktopDiagnosticReports(dir, reporter);
  await until(async () => (await receipts(dir))[0].file === 'delivered');
  assert.equal(files.length, 2);
  assert.ok(files[1].payload.nodeReport);
  assert.equal(notifications, 1);
  assert.equal(notificationStateAtSend, 'attempted');
  assert.equal((await receipts(dir))[0].report, undefined);
});
