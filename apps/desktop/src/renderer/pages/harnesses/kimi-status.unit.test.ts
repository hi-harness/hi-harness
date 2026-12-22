import assert from 'node:assert/strict';
import test from 'node:test';
import { isInstallableHarnessKind, runtimeKinds } from '@hi-harness/contracts';
import { en, zhCN } from '../../i18n/locale-messages.js';
import {
  harnessLabels,
  runtimeIcon,
  runtimeSearch,
  runtimeDisplayOrder,
} from './runtime-labels.js';
import { KIMI_DOCS_URL, KIMI_LOGIN_COMMAND, classifyKimiUnavailable } from './kimi-status.js';

test('Kimi is registered as discoverable-only with canonical label and generic icon fallback', () => {
  assert.equal(runtimeKinds.includes('kimi'), true);
  assert.equal(isInstallableHarnessKind('kimi'), false);
  assert.equal(harnessLabels.kimi, 'Kimi Code CLI');
  assert.equal(runtimeIcon('kimi'), undefined);
  assert.equal(runtimeDisplayOrder.filter((kind) => kind === 'kimi').length, 1);
  assert.ok(runtimeSearch('Kimi Code').matches('kimi'));
  assert.ok(runtimeSearch('Moonshot').matches('kimi'));
  assert.ok(!runtimeSearch('DeepSeek').matches('kimi'));
  assert.equal(KIMI_LOGIN_COMMAND, 'kimi login');
  assert.equal(
    KIMI_DOCS_URL,
    'https://moonshotai.github.io/kimi-code/en/guides/getting-started.html',
  );
});

test('classifyKimiUnavailable distinguishes auth and missing CLI without misclassifying generic errors', () => {
  assert.equal(
    classifyKimiUnavailable(
      'Kimi Code CLI authentication required (model_authorization_failed). Run `kimi login` on the Runtime host and verify your subscription or account access.',
    ),
    'auth',
  );
  assert.equal(
    classifyKimiUnavailable('No usable Kimi Code CLI installation was found'),
    'missing_cli',
  );
  assert.equal(classifyKimiUnavailable('harness_cli_missing'), 'missing_cli');
  assert.equal(classifyKimiUnavailable('unavailable'), 'unavailable');
  assert.equal(classifyKimiUnavailable('Request timed out'), 'unavailable');
  assert.equal(classifyKimiUnavailable(undefined), 'unavailable');
});

test('Kimi and binary effort localization keys stay synchronized across English and Chinese', () => {
  const keys = [
    'desktop.modelPicker.effort.on',
    'desktop.chat.kimiAuthorization',
    'settings.harnessSettings.usesYourConfiguredKimi',
    'settings.harnessSettings.kimiExternalInstallHint',
    'settings.harnessSettings.kimiCliMissing',
    'settings.harnessSettings.kimiAuthRequired',
    'settings.harnessSettings.kimiSignIn',
    'settings.harnessSettings.kimiCopyCommand',
    'settings.harnessSettings.kimiDocsLink',
    'settings.harnessSettings.kimiModelDiscoveryNote',
    'settings.onboarding.needsSignIn',
  ] as const;
  for (const key of keys) {
    assert.ok(en[key].trim(), `en:${key}`);
    assert.ok(zhCN[key].trim(), `zhCN:${key}`);
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, `en:${key}`);
  }
  assert.match(en['desktop.chat.kimiAuthorization'], /kimi login/);
  assert.match(zhCN['desktop.chat.kimiAuthorization'], /kimi login/);
  assert.equal(en['desktop.modelPicker.effort.on'], 'On');
  assert.equal(zhCN['desktop.modelPicker.effort.on'], '开启');
});
