import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { RunProgressBubble } from './run-progress-bubble.js';

test('progress bubble shows the current step count and the step list', () => {
  const html = renderToStaticMarkup(
    <RunProgressBubble
      label="正在执行操作"
      steps={[
        { id: 1, label: '读取文件', state: 'done' },
        { id: 2, label: '执行操作', state: 'active' },
        { id: 3, label: '检索网页', state: 'done' },
      ]}
    />,
  );
  assert.match(html, /正在执行操作/);
  assert.match(html, /第 2 步 \/ 共 3 步/);
  assert.match(html, /1\..*读取文件/);
  assert.match(html, /2\..*执行操作/);
  assert.match(html, /3\..*检索网页/);
  assert.match(html, /aria-current="step"/);
});

test('progress bubble collapses older steps and keeps a plain label without steps', () => {
  const steps = Array.from({ length: 7 }, (_, index) => ({
    id: index + 1,
    label: `步骤 ${index + 1}`,
    state: index === 6 ? ('active' as const) : ('done' as const),
  }));
  const html = renderToStaticMarkup(<RunProgressBubble label="正在执行操作" steps={steps} />);
  assert.match(html, /第 7 步 \/ 共 7 步/);
  assert.match(html, /前 2 步/);
  assert.doesNotMatch(html, />1\.</);
  const plain = renderToStaticMarkup(<RunProgressBubble label="正在处理" />);
  assert.match(plain, /正在处理/);
  assert.doesNotMatch(plain, /processing-steps|第 .* 步/);
});

test('progress keeps stable ordinals when the event window only holds recent steps', () => {
  const html = renderToStaticMarkup(
    <RunProgressBubble
      label="正在执行操作"
      totalSteps={50}
      steps={[
        { id: 401, label: '步骤 48', state: 'done' },
        { id: 402, label: '步骤 49', state: 'done' },
        { id: 403, label: '步骤 50', state: 'active' },
      ]}
    />,
  );
  assert.match(html, /第 50 步 \/ 共 50 步/);
  assert.match(html, /前 47 步/);
  assert.match(html, /48\..*步骤 48/);
  assert.match(html, /49\..*步骤 49/);
  assert.match(html, /50\..*步骤 50/);
  assert.doesNotMatch(html, /第 [123] 步/);

  const rolled = renderToStaticMarkup(
    <RunProgressBubble label="正在组织回复" totalSteps={47} steps={[]} />,
  );
  assert.match(rolled, /第 47 步 \/ 共 47 步/);
  assert.match(rolled, /前 47 步/);
  assert.match(rolled, /正在组织回复/);
});
