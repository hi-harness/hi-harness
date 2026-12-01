import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const renderer = new URL('../src/renderer/', import.meta.url);
const han = /\p{Script=Han}/u;

const nonInterfaceText = new Map([
  [
    'App.tsx',
    new Set([
      // Handoff prompt and startup diagnostics.
      '关于 {name}，我想和你讨论一下：',
      '无法读取 App 启动耗时',
      '无法显示 App 主窗口',
      'App 启动耗时上报失败',
      '页面启动埋点上报失败',
    ]),
  ],
  ['onboarding.tsx', new Set(['我最近主要在忙： 接下来最重要的是： 希望 hi harness 帮我：'])],
  [
    'items-page.tsx',
    new Set([
      // Drafts passed to the assistant.
      '请协助处理下面这条事项，仍由我负责完成。',
      '请协助处理下面这条任务，仍由我负责完成。',
      '事项：',
      '事项编号：',
      '任务：',
      '任务编号：',
      '目标编号：',
    ]),
  ],
  [
    'message-references.ts',
    new Set([
      // Footer embedded in legacy chat messages. The UI strips it before rendering.
      '引用 {ref.sourceLabel} · {ref.title}',
    ]),
  ],
  [
    'resource-approval.tsx',
    new Set([
      // Server's legacy suffix, stripped from the tool command before rendering.
      '本次同意还将授权以下资源，仅在当前任务有效：',
    ]),
  ],
  [
    'language-settings.tsx',
    new Set([
      // Use the language's own name in the picker.
      '简体中文',
    ]),
  ],
]);

test('Desktop renderer uses locale messages for Chinese interface strings', () => {
  const missed = [];
  const files = readdirSync(renderer, { recursive: true, withFileTypes: true }).filter(
    (entry) =>
      entry.isFile() &&
      /\.[jt]sx?$/.test(entry.name) &&
      !/\.(test|d)\.[jt]sx?$/.test(entry.name) &&
      entry.name !== 'locale-messages.ts',
  );
  for (const entry of files) {
    const file = entry.name;
    const source = ts.createSourceFile(
      file,
      readFileSync(join(entry.parentPath, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    function check(node, literal) {
      const text = literal.trim().replace(/\s+/g, ' ');
      if (!han.test(text) || nonInterfaceText.get(file)?.has(text)) return;
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      missed.push(`${file}:${line + 1} ${text}`);
    }
    function visit(node) {
      if (
        ts.isJsxText(node) ||
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node)
      ) {
        check(node, node.text);
      }
      if (ts.isTemplateExpression(node)) {
        check(
          node,
          node.head.text +
            node.templateSpans
              .map(
                ({ expression, literal }) => '{' + expression.getText(source) + '}' + literal.text,
              )
              .join(''),
        );
        for (const span of node.templateSpans) visit(span.expression);
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(missed, [], 'Move desktop interface strings into the locale messages');
});
