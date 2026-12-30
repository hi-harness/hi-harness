import assert from 'node:assert/strict';
import test from 'node:test';
import { redactDevicePayload } from '../dist/device-redaction.js';

test('redactDevicePayload strips fileRoots and host workspace paths from nested tool/approval/artifact fields while keeping prose and command semantics', () => {
  const workspace = '/private/var/folders/4f/abc123/T/hh-review-xyz/agents/default/workspace';
  const symlinkWorkspace = '/var/folders/4f/abc123/T/hh-review-xyz/agents/default/workspace';
  const snapshot = {
    conversationId: 'conv-1',
    fileRoots: [workspace],
    messages: [
      {
        id: 'm1',
        role: 'user',
        text: `Please inspect ${workspace}/notes.md as I typed verbatim`,
      },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Done reviewing notes.md.',
      },
    ],
    events: [
      {
        id: 'ev1',
        event: {
          type: 'tool.started',
          input: {
            command: `cat ${workspace}/release/checklist.md`,
            cwd: symlinkWorkspace,
            file_path: `${workspace}/release/checklist.md`,
          },
          output: {
            stdout: `Read ${symlinkWorkspace}/release/checklist.md successfully`,
          },
        },
      },
      {
        id: 'ev2',
        event: {
          type: 'approval.requested',
          request: {
            approvalId: 'apr-1',
            details: {
              cwd: workspace,
              command: 'git status --short',
              files: [`${workspace}/release/checklist.md`],
            },
          },
        },
      },
    ],
    artifacts: [
      {
        artifactId: 'art-1',
        type: 'doc',
        title: 'Release Checklist',
        fileRoot: workspace,
        path: `${workspace}/release/checklist.md`,
      },
    ],
  };

  const redacted = redactDevicePayload(snapshot, { workspaceRoots: [workspace] });

  // 1. fileRoots stripped
  assert.equal('fileRoots' in redacted, false);

  // 2. User prose preserved verbatim
  assert.equal(redacted.messages[0].text, snapshot.messages[0].text);

  // 3. Nested tool input/output/approval cwd have ZERO host workspace paths while keeping semantics
  const ev1 = redacted.events[0].event;
  assert.equal(ev1.input.cwd, 'workspace');
  assert.equal(ev1.input.file_path, 'release/checklist.md');
  assert.equal(ev1.input.command, 'cat ./release/checklist.md');
  assert.equal(ev1.output.stdout, 'Read ./release/checklist.md successfully');

  const ev2 = redacted.events[1].event;
  assert.equal(ev2.request.details.cwd, 'workspace');
  assert.equal(ev2.request.details.command, 'git status --short');
  assert.deepEqual(ev2.request.details.files, ['./release/checklist.md']);

  // 4. Artifact fileRoot stripped & path relativized
  assert.equal('fileRoot' in redacted.artifacts[0], false);
  assert.equal(redacted.artifacts[0].path, 'release/checklist.md');

  // 5. Generic system-field JSON contains neither /var/folders nor /private/var
  const systemJson = JSON.stringify({
    events: redacted.events,
    artifacts: redacted.artifacts,
  });
  assert.equal(systemJson.includes('/var/folders'), false);
  assert.equal(systemJson.includes('/private/var'), false);
});

test('redactDevicePayload scrubs generic /Users and Windows C:\\Users paths in ConversationRun responses', () => {
  const run = {
    runId: 'run-9',
    events: [
      {
        type: 'tool.result',
        input: { path: '/Users/alice/Documents/secret/file.txt' },
        output: { text: 'Copied from C:\\Users\\alice\\Desktop\\draft.md' },
      },
    ],
  };

  const redacted = redactDevicePayload(run);
  assert.equal(redacted.events[0].input.path, '~/Documents/secret/file.txt');
  assert.equal(redacted.events[0].output.text, 'Copied from ~\\Desktop\\draft.md');
  assert.equal(JSON.stringify(redacted).includes('alice'), false);
});

test('device replies keep images in prose, distinct from attachments, links, code and user input', async () => {
  const { projectDeviceMessage } = await import('../dist/runtime-routes.js');
  const id = '12345678-1234-1234-1234-123456789012';
  const attachment = `![upload](</work/.hh-attachments/${id}/upload.png>)`;
  const body = [
    'Before ![chart](</work/a b.png>) after',
    attachment,
    '![second][diagram]',
    '',
    '[diagram]: /work/second.png',
    '[file]: /work/other.png',
    '',
    '`![example](/work/example.png)` and /work/image.png',
    '```',
    '![example](/work/example.png)',
    '```',
  ].join('\n');
  const original = { id: 'm', role: 'assistant', text: body };
  const user = { id: 'user', role: 'user', text: '![input](/work/file.png)' };
  const snapshot = redactDevicePayload(
    { conversationId: 'c', messages: [original, user] },
    { transformMessage: projectDeviceMessage },
  );
  const [reply, input] = snapshot.messages;
  assert.deepEqual(input, user);
  assert.equal(original.text, body);
  assert.deepEqual(reply.attachments, [{ attachmentId: id, kind: 'image', name: 'upload' }]);
  assert.equal(
    reply.text,
    body
      .replace('\n' + attachment, '')
      .replace('</work/a b.png>', '/v1/chat/conversations/c/messages/m/inline-images/0')
      .replace(
        '![second][diagram]',
        '![second](/v1/chat/conversations/c/messages/m/inline-images/1)',
      )
      .replace('[diagram]: /work/second.png\n', ''),
  );
});
test('projected local links keep their original offsets across images, history and repeated definitions', async () => {
  const { projectDeviceMessage } = await import('../dist/runtime-routes.js');
  const text = [
    '🗂 ![chart](./image.png) [Read][ref] [Read][ref]',
    '[Read](file:///work/private/report.md) [Other](./data.zip)',
    '[Web](https://example.org/x.md) `[Code](secret.md)`',
    '',
    '[ref]: </work/private/report.md>',
  ].join('\n');
  const reply = projectDeviceMessage(
    {
      id: 'native:m',
      role: 'assistant',
      text: '<system-reminder>hidden</system-reminder>\n' + text,
    },
    'chat',
  );
  assert.deepEqual(
    reply.fileLinks.map((l) => l.name),
    ['report.md', 'report.md', 'report.md', 'data.zip'],
  );
  assert.deepEqual(
    reply.fileLinks.map((l) => l.offset),
    [...text.matchAll(/\[(?:Read|Other)\]/g)].map((m) => m.index),
  );
  for (const ref of reply.fileLinks)
    assert.ok(reply.text.includes('(#hh-file-' + ref.offset + ')'));
  assert.doesNotMatch(reply.text, /private|system-reminder/);
  assert.match(reply.text, /https:\/\/example.org\/x.md/);
  assert.ok(reply.text.includes('`[Code](secret.md)`'));
  assert.equal(projectDeviceMessage({ id: 'm', role: 'user', text }, 'chat').fileLinks, undefined);
});
