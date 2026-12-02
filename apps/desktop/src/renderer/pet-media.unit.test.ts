import assert from 'node:assert/strict';
import test from 'node:test';
import { petText } from './pet-text.js';

test('pet metadata honors the hi harness language and gives the released localization contract precedence', () => {
  const legacy = {
    name: '猫',
    description: '默认简介',
    localization: {
      defaultLocale: 'zh-CN',
      translations: { en: { name: 'Cat', description: 'English description' } },
    },
  };
  assert.equal(petText(legacy, 'en').name, 'Cat');
  assert.equal(petText(legacy, 'zh-CN').name, '猫');
  const both = { ...legacy, translations: { en: { name: 'Miduo' } } };
  assert.equal(petText(both, 'en').name, 'Cat');
  assert.equal(petText(both, 'en').description, 'English description');
  assert.equal(petText(both).name, '猫');
});
