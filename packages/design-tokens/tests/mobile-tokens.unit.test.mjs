import assert from 'node:assert/strict';
import test from 'node:test';
import { getHhMobileTheme, hhMobilePalettes } from '../dist/index.js';

test('mobile design tokens contain only resolved platform-agnostic color values', () => {
  const lightKeys = Object.keys(hhMobilePalettes.light).sort();
  const darkKeys = Object.keys(hhMobilePalettes.dark).sort();
  assert.deepEqual(
    lightKeys,
    darkKeys,
    'light and dark mobile palettes must define identical keys',
  );

  for (const mode of ['light', 'dark']) {
    const theme = getHhMobileTheme(mode);
    assert.equal(theme.mode, mode);
    for (const [token, value] of Object.entries(theme.colors)) {
      assert.equal(typeof value, 'string', `${mode}.${token} must be a string`);
      assert.doesNotMatch(
        value,
        /var\(|calc\(|color-mix\(/i,
        `${mode}.${token} must not contain web-only CSS expressions`,
      );
      assert.match(
        value,
        /^(#[0-9A-Fa-f]{6}|rgba?\(.+\))$/,
        `${mode}.${token} must be a resolved hex or rgb(a) color`,
      );
    }
  }
});
