import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createSyncConnection } from '@hi-harness/client-sdk';
import { Shell } from '../src/Shell';
import { LocaleProvider } from '../src/ui/index';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
async function verify(locale) {
  const items = [{ conversationId: 'main', purpose: 'main', title: 'First chat' }];
  let reads = 0;
  let stream;
  const resumed = Promise.withResolvers();
  const connection = {
    transportKind: 'hub',
    gateway: { agents: async () => ({ items: [{ agentId: 'a', name: 'Agent' }] }) },
    forAgent: () => ({
      connect: (options) =>
        createSyncConnection((cursor, receiver) => {
          if (stream) resumed.resolve(cursor);
          stream = receiver;
          return { close() {}, ping() {} };
        }, options),
      async request(path) {
        if (path === '/v1/conversations') {
          reads++;
          return { items: items.slice() };
        }
        if (path.startsWith('/v1/chat/conversations/main?'))
          return { conversationId: 'main', status: 'idle', messages: [] };
        throw Error('Unexpected request ' + path);
      },
    }),
  };
  const root = createRoot(document.querySelector('#root'));
  const ready = { type: 'ready', protocolVersion: 1, accountId: 'account', agentId: 'a' };
  const deliver = (...events) =>
    act(async () => {
      for (const event of events) stream.message(event);
    });
  await act(async () =>
    root.render(
      <LocaleProvider locale={locale}>
        <Shell session={{ connection, host: { hostName: 'Local' } }} />
      </LocaleProvider>,
    ),
  );
  await deliver(ready, { type: 'invalidate', cursor: '1' });
  const before = reads;
  await deliver({ type: 'caught_up', cursor: '1' });
  if (reads !== before) throw Error('Duplicate list read after the initial baseline');
  await act(async () => {
    stream.close();
    items.push({ conversationId: 'side', purpose: 'history', title: 'Added while offline' });
    if ((await resumed.promise) !== '1') throw Error('Expected cursor resume');
  });
  await deliver(
    ready,
    { type: 'invalidate', conversationIds: ['side'], cursor: '2' },
    { type: 'caught_up', cursor: '2' },
  );
  if (!document.body.textContent.includes('Added while offline'))
    throw Error('Missing conversation after reconnect, extra list reads: ' + (reads - before));
  await deliver(
    { type: 'invalidate', conversationIds: ['main'], cursor: '3' },
    { type: 'caught_up', cursor: '3' },
  );
  if (reads !== before + 1) throw Error('Unexpected list reads: ' + (reads - before));
  await act(async () => root.unmount());
}
try {
  for (const locale of ['en', 'zh-CN']) await verify(locale);
  document.body.dataset.verification = 'passed';
} catch (error) {
  document.body.textContent = String(error);
}
