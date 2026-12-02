import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourceApprovalDetails } from './resource-approval.js';

test('命令保留换行、引号及参数并安全转义，缺少命令时明确提示', () => {
  const command = 'echo "<script>text</script>"\nprintf "%s" "第二行"';
  const html = renderToStaticMarkup(<ResourceApprovalDetails details={{ command }} />);
  assert.equal(
    html,
    renderToStaticMarkup(
      <div className="approval-details">
        <code>{command}</code>
      </div>,
    ),
  );
  assert.doesNotMatch(html, /<script>/);
  assert.match(renderToStaticMarkup(<ResourceApprovalDetails details={{}} />), /未提供命令/);
});
