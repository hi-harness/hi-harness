import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import postcss from 'postcss';
import parseValue from 'postcss-value-parser';
import { hhTheme } from '../../packages/design-tokens/src/theme.ts';

function requiredVariables(value) {
  const required = [];
  parseValue(value).walk((node) => {
    if (node.type !== 'function' || node.value !== 'var') return;
    const name = node.nodes.find((part) => part.type === 'word');
    if (name && !node.nodes.some((part) => part.type === 'div' && part.value === ','))
      required.push(name.value);
  });
  return required;
}

test('only require CSS variables without a fallback, including nested references', () => {
  assert.deepEqual(requiredVariables('var(--optional, var(--required)) var(--empty,)'), [
    '--required',
  ]);
  assert.deepEqual(requiredVariables('calc(var( /* gap */ --size ) * 2) "var(--text)"'), [
    '--size',
  ]);
});

test('desktop CSS uses declared variables and scalable body text', () => {
  // Component libraries and dynamically named theme assets set these at runtime.
  const defined = new Set([
    '--toast-width',
    '--trigger-width',
    '--skin-width',
    '--skin-opacity',
    '--skin-motif',
    '--radix-select-trigger-width',
    '--radix-select-content-available-width',
    '--radix-select-content-available-height',
    '--radix-popover-content-available-width',
    '--radix-popover-content-available-height',
  ]);
  for (const name of Object.keys({ ...hhTheme.colors, ...hhTheme.metrics }))
    defined.add(name === 'overlay' ? '--hh-backdrop' : '--' + name);
  const references = [];
  const fixed = [];
  for (const file of globSync('apps/desktop/src/**/*.{css,ts,tsx}')) {
    if (file.includes('.test.')) continue;
    const source = readFileSync(file, 'utf8');
    if (!file.endsWith('.css')) {
      for (const [, name] of source.matchAll(
        /(?:setProperty\(\s*['"]|['"](?=--[\w-]+['"]\s*:))(--[\w-]+)['"]/g,
      ))
        defined.add(name);
      continue;
    }
    const vendor = file.split(/[\\/]/).includes('vendor');
    postcss.parse(source, { from: file }).walkDecls((decl) => {
      if (decl.prop.startsWith('--')) defined.add(decl.prop);
      if (vendor) return;
      if (
        decl.prop === 'line-height' &&
        /^\d+(?:\.\d+)?px$/.test(decl.value) &&
        decl.parent.nodes.some(
          (d) => d.prop === 'font-size' && d.value === 'var(--hh-font-size-base)',
        )
      )
        fixed.push({ file, line: decl.source.start.line, selector: decl.parent.selector });
      if (!decl.value.includes('var(')) return;
      for (const name of requiredVariables(decl.value))
        references.push({ file, line: decl.source.start.line, name });
    });
  }
  const missing = references.filter(({ name }) => !defined.has(name));
  assert.deepEqual(missing, []);
  assert.deepEqual(fixed, [], 'Body text needs a scalable line height');
});
