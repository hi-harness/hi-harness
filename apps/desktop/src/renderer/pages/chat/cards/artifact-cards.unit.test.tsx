import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatMessage, ConversationArtifact } from '@hi-harness/contracts';
import {
  ArtifactCards,
  ArtifactPreviewPanel,
  ArtifactPreviewContent,
  artifactsByMessage,
} from './artifact-cards.js';

const artifact: ConversationArtifact = {
  id: 'artifact',
  runId: 'run-1',
  type: 'doc',
  subtype: 'md',
  title: '项目周报',
  summary: '已完成的结果',
  path: '/workspace/report.md',
  createdAt: '2026-11-11T00:00:00Z',
};

test('speak replies carry their Run in source and keep artifacts below the final reply', () => {
  const query: ChatMessage = {
    id: 'query',
    role: 'user',
    text: 'Write a story',
    runId: artifact.runId!,
    createdAt: artifact.createdAt,
  };
  const reply: ChatMessage = {
    id: 'reply',
    role: 'assistant',
    text: 'Story ready',
    createdAt: artifact.createdAt,
    source: { kind: 'speak', conversationId: 'chat', runId: artifact.runId! },
  };
  const messages = [
    query,
    reply,
    { ...query, id: 'steer' },
    { ...reply, id: 'final' },
    { ...query, id: 'next-query', runId: 'next-run' },
  ];
  assert.deepEqual([...artifactsByMessage(messages, [artifact]).keys()], ['final']);
  // A report from another conversation must not borrow the source Run's artifacts.
  assert.equal(
    artifactsByMessage([{ ...reply, source: { ...reply.source!, kind: 'goal' } }], [artifact]).size,
    0,
  );
});

test('HTML previews isolate the document from the desktop host', () => {
  const html = renderToStaticMarkup(
    <ArtifactPreviewContent preview={{ kind: 'html', content: '<h1>Report</h1>' }} title="产物" />,
  );
  assert.match(html, /sandbox=""/);
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /allow-scripts|allow-same-origin/);
});

test('message web previews isolate the page and keep an original link', () => {
  const html = renderToStaticMarkup(
    <ArtifactPreviewPanel
      conversationId="chat"
      artifact={{ webUrl: 'https://example.com/', title: 'Example' }}
    />,
  );
  assert.match(html, /<iframe[^>]*sandbox=""/);
  assert.match(html, /referrerPolicy="no-referrer"/i);
  assert.match(html, /href="https:\/\/example.com\/"/);
  assert.doesNotMatch(html, /allow-scripts|allow-same-origin/);
});

test('sidechat file actions keep their source in previews, nested Markdown and reply menus', async (t) => {
  const { window, document } = parseHTML('<html><body></body></html>');
  Object.assign(globalThis, {
    window,
    document,
    innerWidth: 1024,
    innerHeight: 720,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
    },
  });
  const calls: unknown[] = [];
  window.webkit = {
    messageHandlers: {
      hh: {
        async postMessage(input: unknown) {
          calls.push(input);
          if ((input as { method: string }).method === 'inspectChatFile')
            return (input as { path: string }).path.endsWith('large.txt') ? 'reveal' : 'preview';
          return { kind: 'markdown', content: '[More](/project/more.md)' };
        },
      },
    },
  };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.body);
  t.after(() => act(() => root.unmount()));
  await import('../../../host/chat-client.js');
  await import('../../../host/native-channels.js');
  const path = '/project/report.md';
  await act(async () => {
    root.render(
      <ArtifactPreviewPanel
        conversationId="sidechat"
        artifact={{ messageId: 'native:1', offset: 0, path, title: 'report.md' }}
      />,
    );
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button.markdown-file-link')!.click();
  });
  assert.deepEqual(calls.at(-1), {
    method: 'revealAuthorizedFile',
    identity: null,
    conversationId: 'sidechat',
    messageId: 'native:1',
    path,
  });

  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-file-path="/project/more.md"]')!.click();
  });
  assert.deepEqual(calls.at(-1), {
    method: 'revealAuthorizedFile',
    identity: null,
    conversationId: 'sidechat',
    messageId: 'native:1',
    path: '/project/more.md',
  });
  await act(async () => {
    root.render(<ArtifactPreviewPanel conversationId="sidechat" artifact={artifact} />);
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-file-path="/project/more.md"]')!.click();
  });
  assert.deepEqual(calls.at(-1), {
    method: 'revealAuthorizedFile',
    identity: null,
    conversationId: 'sidechat',
    artifactId: artifact.id,
    path: '/project/more.md',
  });

  const { addPreviewTab } = await import('./artifact-cards.js');
  const first = { messageId: 'm', offset: 1, path: 'a.md', title: 'a.md' };
  const second = { ...first, offset: 2, path: 'b.md', title: 'b.md' };
  assert.deepEqual(addPreviewTab(addPreviewTab([first], second), { ...first }), [first, second]);
  const mode = document.querySelector<HTMLButtonElement>('.preview-mode')!;
  await act(async () => mode.click());
  assert.equal(document.querySelector('.artifact-text')?.textContent, '[More](/project/more.md)');
  await act(async () => mode.click());
  assert.ok(document.querySelector('[data-file-path="/project/more.md"]'));
  const { MessageMarkdown } = await import('../messages/message-markdown.js');
  for (const [url, embed] of [
    ['https://github.com/example/project/pull/42', false],
    ['https://www.github.com/example/project', false],
    ['https://github.com.example.org/page', true],
    ['https://example.org/page', true],
  ] as const) {
    let previewed = false;
    await act(async () =>
      root.render(
        <MessageMarkdown
          text={'[link](' + url + ')'}
          messageId="reply"
          conversationId="sidechat"
          onPreview={() => {
            previewed = true;
          }}
        />,
      ),
    );
    const link = document.querySelector('a')!;
    assert.equal(link.getAttribute('href'), url);
    const click = new window.Event('click', { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(click);
    });
    assert.equal(Boolean(click.defaultPrevented), embed);
    assert.equal(previewed, embed);
  }
  let opened = 0;
  for (const file of [
    '/Downloads/build.DMG',
    'preview-655-2130/',
    'samples.zip',
    'README',
    '/Downloads/',
    '/work/large.txt',
    '/work/report.md',
  ]) {
    const before = calls.length;
    await act(async () =>
      root.render(
        <MessageMarkdown
          text={'[link](' + file + ')'}
          conversationId="sidechat"
          messageId="reply"
          onPreview={() => {
            opened++;
          }}
        />,
      ),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('.markdown-file-link')!.click(),
    );
    const actions = calls.slice(before).map((call) => (call as { method: string }).method);
    assert.deepEqual(
      actions,
      file.endsWith('report.md')
        ? ['inspectChatFile']
        : file.endsWith('large.txt')
          ? ['inspectChatFile', 'revealAuthorizedFile']
          : ['revealAuthorizedFile'],
    );
    if (file.endsWith('/'))
      assert.equal(document.querySelectorAll('button.markdown-file-download').length, 1);
  }
  assert.equal(opened, 1);
  await act(async () =>
    root.render(
      <ArtifactCards
        conversationId="sidechat"
        artifacts={[{ ...artifact, path: '/Downloads/build.dmg' }]}
        onOpen={() => assert.fail('installer must not preview')}
      />,
    ),
  );
  await act(async () => document.querySelector<HTMLButtonElement>('.artifact-card-main')!.click());
  assert.deepEqual(calls.at(-1), {
    method: 'revealAuthorizedFile',
    identity: null,
    path: '/Downloads/build.dmg',
    conversationId: 'sidechat',
    artifactId: artifact.id,
  });
  await act(async () =>
    root.render(
      <MessageMarkdown text="[File](/project/report.md)" conversationId="sidechat" runId="run-1" />,
    ),
  );
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-file-path]')!.click();
  });
  assert.deepEqual(calls.at(-1), {
    method: 'revealAuthorizedFile',
    identity: null,
    conversationId: 'sidechat',
    runId: 'run-1',
    path,
  });
  const { FileMenuItems } = await import('./file-menu-items.js');
  const add = (path: string, source: unknown) => calls.push({ path, source });
  await act(async () =>
    root.render(
      <FileMenuItems
        path={path}
        conversationId="main"
        artifactId={artifact.id}
        onDismiss={() => {}}
        onError={() => assert.fail()}
        onAddFile={add}
      />,
    ),
  );
  await act(async () => {
    document.querySelectorAll<HTMLButtonElement>('button')[2]!.click();
  });
  assert.deepEqual(calls.at(-1), {
    method: 'downloadFile',
    identity: null,
    path,
    conversationId: 'main',
    artifactId: artifact.id,
  });
  await act(async () => {
    document.querySelectorAll<HTMLButtonElement>('button')[3]!.click();
  });
  assert.deepEqual(calls.at(-1), {
    path,
    source: { conversationId: 'main', artifactId: artifact.id },
  });
  const { QuotableMessage } = await import('../messages/message-quote.js');
  const message: ChatMessage = {
    id: 'native:1',
    role: 'assistant',
    text: '[Report](/project/report.md)',
    createdAt: artifact.createdAt,
  };
  const { UserMessage } = await import('../messages/message-reference-chips.js');
  const { attachmentMarkdown } = await import('../attachments.js');
  const attachmentId = '688EB6B5-B5FE-4DA7-B8F8-059093E78E32';
  const upload = '/workspace/.hh-attachments/' + attachmentId + '/report.md';
  const user: ChatMessage = {
    ...message,
    id: 'user-1',
    role: 'user',
    text: attachmentMarkdown({ path: upload, name: 'report.md', kind: 'file' }),
  };
  for (const [source, file, scope] of [
    [message, path, { conversationId: 'sidechat', messageId: message.id }],
    [user, upload, { attachmentId }],
  ] as const) {
    await act(async () => {
      root.render(
        <QuotableMessage
          conversationId="sidechat"
          message={source}
          enabled
          agentName="Assistant"
          onAddFile={add}
          onQuote={() => assert.fail()}
          onJump={() => assert.fail()}
        >
          {source.role === 'user' ? (
            <UserMessage message={source} sources={[]} onPreview={() => assert.fail()} />
          ) : (
            <button data-file-path={path}>Report</button>
          )}
        </QuotableMessage>,
      );
    });
    if (source.role === 'user') {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-file-path]')!.click();
      });
      assert.deepEqual(calls.at(-1), {
        method: 'revealLocalFile',
        identity: null,
        path: upload,
        attachmentId,
      });
    }
    for (const [i, method] of ['openLocalFile', 'revealLocalFile', 'add'].entries()) {
      await act(async () => {
        document.querySelector('[data-file-path]')!.dispatchEvent(
          Object.assign(new window.Event('contextmenu', { bubbles: true }), {
            clientX: 80,
            clientY: 120,
          }),
        );
      });
      await act(async () => {
        document.querySelectorAll<HTMLButtonElement>('.message-context-menu button')[i]!.click();
      });
      if (method === 'add') {
        assert.deepEqual(calls.at(-1), { path: file, source: scope });
        continue;
      }
      assert.deepEqual(calls.at(-1), {
        method,
        identity: null,
        ...scope,
        path: file,
      });
    }
  }
});
