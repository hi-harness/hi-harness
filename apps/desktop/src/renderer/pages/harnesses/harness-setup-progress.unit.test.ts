import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessInstallProgress } from '@hi-harness/contracts';
import type { Progress } from './harness-setup-progress.js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';

test('setupHarness polls Runtime progress, keeps retry blocked until cancel finishes, and maps timeout errors', async (t) => {
  t.mock.method(globalThis, 'BroadcastChannel', EventTarget);
  const { window, document } = parseHTML('<html><body></body></html>');
  const storage = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    configurable: true,
  });
  Object.defineProperty(window, 'screen', { value: {}, configurable: true });
  Object.defineProperty(globalThis, 'screen', { value: {}, configurable: true });
  Object.assign(globalThis, {
    window,
    document,
    CSS: { escape: (value: string) => value },
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement ?? window.Element,
    Node: window.Node,
  });

  const { client } = await import('../../host/chat-client.js');
  const { cancelHarnessSetup, HarnessSetupProgress, setupHarness, setupLabel } = await import(
    './harness-setup-progress.js'
  );
  const { initializeLanguage } = await import('../../i18n/locale.js');

  let runtimeStatus: HarnessInstallProgress = {
    kind: 'dsh',
    state: 'running',
    stage: 'downloading',
    receivedBytes: 4_200_000,
    totalBytes: 10_000_000,
    percent: 42,
  };
  let rejectInstall: ((error: Error) => void) | undefined;
  let resolveCancel: ((value: HarnessInstallProgress) => void) | undefined;

  t.mock.method(client, 'harnessInstallProgress', async () => runtimeStatus);
  t.mock.method(
    client,
    'installHarness',
    () =>
      new Promise<{ version: string }>((_, reject) => {
        rejectInstall = reject;
      }),
  );
  t.mock.method(
    client,
    'cancelHarnessInstall',
    () =>
      new Promise<HarnessInstallProgress>((resolve) => {
        resolveCancel = resolve;
      }),
  );

  // Verify determinate download progress & cancel button render in both EN and zh-CN.
  const sampleProgress: Progress = {
    phase: 'download',
    steps: ['download'],
    stage: 'downloading',
    receivedBytes: 4_200_000,
    totalBytes: 10_000_000,
    percent: 42,
  };
  const setLang = (lang: 'en' | 'zh-CN') => {
    storage.set('hh.desktop.language', lang);
    initializeLanguage();
  };
  setLang('en');
  assert.equal(setupLabel(sampleProgress), 'Downloading 42%…');
  const enHtml = renderToStaticMarkup(
    createElement(HarnessSetupProgress, { progress: sampleProgress, onCancel: () => {} }),
  );
  assert.match(enHtml, /data-determinate="true"/);
  assert.match(enHtml, /width:42%/);
  assert.match(enHtml, /4\.2 \/ 10\.0 MB/);
  assert.match(enHtml, /Cancel/);

  setLang('zh-CN');
  assert.equal(setupLabel(sampleProgress), '正在下载 42%…');
  assert.equal(
    setupLabel({ ...sampleProgress, stage: 'installing', percent: undefined }),
    '正在安装组件…',
  );
  assert.equal(
    setupLabel({ ...sampleProgress, stage: 'initializing', percent: undefined }),
    '正在初始化…',
  );
  const zhHtml = renderToStaticMarkup(
    createElement(HarnessSetupProgress, { progress: sampleProgress, onCancel: () => {} }),
  );
  assert.match(zhHtml, /取消/);

  // Cancel keeps Retry blocked until Runtime's cancel cleanup finishes.
  const firstSetup = setupHarness('dsh', false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const cancelPromise = cancelHarnessSetup('dsh');
  await assert.rejects(() => setupHarness('dsh', false), /harness_connecting/);

  runtimeStatus = { kind: 'dsh', state: 'cancelled', stage: 'downloading' };
  rejectInstall?.(new Error('unavailable'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Still blocked until cancelHarnessInstall resolves.
  await assert.rejects(() => setupHarness('dsh', false), /harness_connecting/);

  resolveCancel?.(runtimeStatus);
  await cancelPromise;
  await assert.rejects(firstSetup, /harness_install_cancelled/);

  // Retry is now unlocked and maps Runtime timeout state cleanly.
  const secondSetup = setupHarness('dsh', false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  runtimeStatus = { kind: 'dsh', state: 'timed_out', stage: 'installing' };
  rejectInstall?.(new Error('unavailable'));
  await assert.rejects(secondSetup, /harness_install_timed_out/);
});
