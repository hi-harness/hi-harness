import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PluginPackagePreview } from '@hi-harness/contracts';
import { initializeLanguage } from '../../i18n/locale.js';
import { PackagePreviewDetails } from './package-preview-details.js';

test('preview compares declared and revoked permissions and never infers removals from a dynamic manifest', () => {
  let language = 'en';
  Object.defineProperties(globalThis, {
    window: { value: { localStorage: { getItem: () => language } }, configurable: true },
    document: { value: { documentElement: { lang: '' } }, configurable: true },
  });
  try {
    initializeLanguage();
    const data: PluginPackagePreview = {
      state: 'preview',
      name: '@fixture/demo',
      kind: 'extension',
      checkedFiles: 3,
      runtimeChecks: false,
      version: '2.0.0',
      permissions: ['hooks:listen', 'storage:read', 'secrets:manage'],
      installed: {
        version: '1.0.0',
        permissions: ['storage:read', 'secrets:manage', 'http:register'],
        revoked: ['secrets:manage'],
      },
    };
    const render = (result: PluginPackagePreview) =>
      renderToStaticMarkup(<PackagePreviewDetails data={result} />).replace(/<[^>]+>/g, ' ');
    const markup = render({ ...data, pluginId: 'fixture' });
    assert.match(markup, /1.0.0 → 2.0.0/);
    assert.match(markup, /New permissions\s+hooks:listen/);
    assert.match(markup, /Retained permissions\s+storage:read/);
    assert.match(markup, /Previously revoked permissions requested again\s+secrets:manage/);
    assert.match(markup, /No longer declared\s+http:register/);
    assert.equal(markup.match(/secrets:manage/g)?.length, 1);
    const dynamic = render({ ...data, runtimeChecks: true });
    assert.doesNotMatch(dynamic, /No longer declared|http:register/);
    language = 'zh-CN';
    initializeLanguage();
    assert.match(render({ ...data, runtimeChecks: true }), /以下信息可能不完整/);
    assert.match(render({ ...data, pluginId: 'fixture' }), /新增权限\s+hooks:listen/);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  }
});
