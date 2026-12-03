import { singleApplication } from '@hh/plugin-sdk';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ChannelError, type Event, type JsonValue, type PluginManifest } from '@hh/contracts';
import { createChannelWorker, type ChannelPluginFactory, type ChannelWorker } from '@hh/plugin-sdk';
import { createFeishuAccess } from './authorization.js';
import type { FeishuIdentity } from './cli.js';
import { desktop, managedCliPath, prepareFeishuCli } from './desktop.js';
import { attachNotices } from './notices.js';
import { createMessagePriority } from './priority.js';
import { createDocWatch } from './watch.js';

export const manifest = {
  id: 'feishu',
  kind: 'channel',
  name: '飞书',
  localization: { defaultLocale: 'zh-CN', translations: { en: { name: 'Feishu' } } },
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

const sources = [
  { id: 'im', name: '飞书消息', icon: 'message', eventApp: 'feishu.im' },
  { id: 'docs', name: '飞书文档', icon: 'document', eventApp: 'feishu.docs' },
] as const;

export const channelPlugin: ChannelPluginFactory = {
  id: 'feishu',
  desktop,
  async configure(value, { baseDirectory }) {
    const { cliPath } = z.strictObject({ cliPath: z.string().min(1) }).parse(value);
    const binary = resolve(baseDirectory, cliPath);
    const access = createFeishuAccess(binary, baseDirectory);
    const connectionId = 'feishu';
    return singleApplication({
      close: () => access.close(),
      registration: {
        connectionId,
        ...(binary === managedCliPath(resolve(baseDirectory))
          ? { prepareConnection: prepareFeishuCli.bind(null, binary) }
          : {}),
        authorization: { ...access.authorization, accountWide: true },
        syncGroups: sources.map(({ id }) => ({ id, sourceIds: [id] })),
        plugin: {
          manifest,
          toolExposure: 'direct',
          presentation: {
            name: '飞书',
            description: '消息与文档',
            summary: '首次连接时下载并校验飞书 CLI，授权后同步消息和关注的云文档。',
            // Official Feishu app mark, bundled for offline display (www.feishu.cn/favicon.ico).
            logo: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAMKADAAQAAAABAAAAMAAAAADbN2wMAAAH7UlEQVRoBdVZWWwbVRQ9492Onc1xTfaWLukq9oSqLKnYBZRSNgn6AagsAgmJRfzxg4SEEDtiER8IBKKAChK0FS1tKYWW0lZQKKV0gxCVJm3ikDiO17EdzrUzSdw4jj1OpeQqNzO237vvnHfvu/e9GWVwcBBDYue1mrqE2kI1UqeSJAnmIHUzNUCNUmGiKtQy6oPUR6geqnw/FSVOUH9R36KupfaDHnBQn6MGqEnqVJcEAfZTBbNL4b+lZPI1VbwwnaSfYO8z8N+TVMd0Qj6EVdbs3eIBP29cVFkL00kk+wSEwHAamgh9bDAJSQWTITZFnF+85J1tBPyOUC9OqqnsVdTIRkVBi70Msy125uriHJ8XAXFRfzKBTQM+rO0/hc54cSQE8iyzAx/XLcEltjIU44uCQijOaHvPfxIv97TjWCzEcMo7+sZ4TGa+2V6KT2rPQ73ZptsPBZE30fVrymvxTvUCtDoqYC0ijhMk/3MkgDd62xFheOqVggjIIAbOVaujEh/ULsaNzioUsxhVAv/A34GD0YBubxZMQJupWpMNr58zHytcHth1ekICsDcRx4u+fxBK6vOCbgKyEIXEK975WOmaoZuErKv1QR8ORQd0eUE3Ac0TNSYrXvI24fZSLxwGfebiDKW3e08gln9J0oYvKoMNG6kmiRdmzMOtTi8sOsJJJfANA93oiseGbeZ7k1EHZAKCEcApu4wCxUsSz3rm4HQiim3B/wpOsBJA2yP/4cZIJYIBFcGwCjWeSKEwm4wosZtR7rKizGXJQJZRB1TuttftAprnAbOrM9rl9UHqwg+s1o+eOow/GNN5CaPOklSgdKq4us+Ji7pt6Dw1AF9vBOGImjJht5lRVWFDY7UL58/3wOt2YPEcN2xWVpPRe6EQC+y9rwINPNKsuRaYX5cXhIxGkks+Y7V+6vQRdLBi5yx1bGwicFebivj+ARgOhZGMJMFyQyWpoV2GRIa2ZXOX2bDyqnPxzEPNKC+1Zj957eDBTbz34PXAwvoMfBN+kGV8Bxf00VgQz/vaEB6nSCnRQVj2h2DZG4TyZwQWlSils3m8RDDEhk2uaqlHaYklVb3Ha42dh4B3eMzZ//eEmMc0kGL3cEU9WksqU4XvzAYKZ9n6fQCOz3thORCGkhgCf2bDMz4bjQpW39yE65Y1QO5FxiUgP+76E3hzI7D1VyBcwP5NTFcZzXjaPRMNZmvGPkfA23YMwLHRD0Mf3ZwTgaBIi8GgYMGsSjx2z3kEP9Jp5E5rOeoqQH75C3htPfDpD4CskXxFvHC5vQKPVjSwPqQfcKTAfxuA/Ws/lBAXwEhUTGjWSAL3r1qYykSju+UkIFbZDx09wPvb0iH1W9uEYw03MHAV3ltew1CqgDkyCNtWgt/cnwY/3GriG5n9hbMrccNljRmzLz0nJCCNJBsEwsCH24E3NgDr96brhfyWS2Sm3EYLVsOL0i0DsG8h+LDkqcLExHhfc9siVDDrjJ59sZJRyHKZFRKybiSkTtIjR08CrXwEdtGcXL2A4+192LOuDeatfqg6wMvsL5lbhWuWysIdO995E9BgSkh19THX7wQOtANXLgKWLQSaarUWI9dNP7bjo68OY9uef6GqhcW8ZkViX2a/nBWYQ4+RggmIBfFGnHgOcD0c7wD2HgOW0xuXk0xN5SDaOwL4cnsb1m05joPHejKK0hgEOb4Q8Muba3H1pXUwZZl96aqLgHSU2RCbEe6/9hzh875OYPdhYF5NDLt/Oohd+46gNxBjm2zzJhZyi/RyV5TggdsvRJnTOm5j3QQ0i9ra6OHj1u9+B/YdNcLXVQdDmYNPy9oZ971IcIPHjUHadVrHHFfZNphtTtx508W4eJEHsg7Gk6IJaIZlDEn3EdUEl7sBg4la2MtqkYgNIOz/F9FgF6IhX6p5mozcjgbGasw/xWCCs7IeN7U24b4VddwZj26jjTZynTQCmknxSBqIETanh7ceWEpmpIiokT7E6JFosBvxaD/iJCeNDQYzTFYnzHY3SsobmfM9eOyucjTO0KyOf510AqOHkl2kiMlSQoAlsPLAk4hHSCaIJMMqmUgfYBQeggxGK4xmOxprXHh8lYK51em+E/0/qwQyBh8iY+Q52pjlOZD8XFcFPHELcGlT3stlbBaymtOROTReBoZJ+0DjZ9pv4SFq9fL0YWqcjJl1+AwP8OSGS+amq6y4P/fyyWqvoC9lDAG7ainPEJcBs7xMBGOLbU6bGQTMJHAnDUlG2biPFZevEM4GCZl9sSsnPgG+bAHfa+l8vZJxpNSo+oPp/c4XP6bPBN0kog2qtdFz1WzIkfXmZuAKVm6JewlbvZKVgGZMilMPwW9ngdr5B3CEG7iEbCY5ffl6RgPtYDGdybS4ogW4YDbgLefTD5s2kv5rTgKaWdlKi1fau4BDJ3jM5I70NDd0J7grzfZEUMg5CM5Tmg4TiW3ZtVYxTKpcgM2iWS7+mhcBbRiZ/TBTd4jPjtSEVF3AxxdUPgkxTrUUMTcBykKUmLZwhQlYPhWBeCBV5DRjk3QtiEC2McUDsjPVCEhWEQ8Umk2y2c7nOyEwrV/ySdbdQo3nw3aKtRHM3wiBtVQu02knISJ+SQh8Q32TyqTJJ6xTXyQzyzb2LeoBWQOy5pjwcDf1YSqzNIooLex99kTCppsq4N+l+oUArylhoku9sb+O18VU8c5UEiZu7KGyrKKTmgr7/wGxhy03aZIycwAAAABJRU5ErkJggg==',
            sources,
            localization: {
              defaultLocale: 'zh-CN',
              translations: {
                en: {
                  name: 'Feishu',
                  description: 'Messages and documents',
                  summary:
                    'The first connection downloads and verifies the Feishu CLI. Authorize to sync messages and the documents you follow.',
                  sourceNames: { im: 'Feishu messages', docs: 'Feishu documents' },
                  abilities: [
                    'Receive messages and thread replies',
                    'Follow document revisions, comments and replies',
                  ],
                  permissions: [
                    'Read conversations and messages you can access',
                    'Read documents, folders and comments',
                    'Subscribe to personal comment notifications',
                  ],
                },
              },
            },
            abilities: ['接收新消息及话题回复', '关注文档版本、评论和回复'],
            permissions: [
              '读取当前身份可见的会话和消息',
              '读取文档、目录与评论',
              '订阅个人文档评论通知',
            ],
          },
          async create(host) {
            let identity: FeishuIdentity;
            let watch: ReturnType<typeof createDocWatch>;
            let priority: ReturnType<typeof createMessagePriority>;
            let notices: ReturnType<typeof attachNotices>;
            const workers = new Map<string, ChannelWorker>();
            let drainingNotices: Promise<void> | undefined;
            const read = (args: string[], signal: AbortSignal) =>
              access.read(host.request, args, signal);
            return {
              capabilities: () => ({
                ingress: ['poll', 'stream'],
                outbound: false,
                resumable: true,
              }),
              account: () => identity?.name,
              async start() {
                identity = await access.identity(host.request, host.signal);
                host.signal.throwIfAborted();
                const connectedAt = Date.now();
                notices = attachNotices({
                  host,
                  connectionId,
                  identity,
                  listen: (signal, onNotice, onReady) =>
                    access.listen(host.request, signal, onNotice, onReady),
                  probe: (signal) =>
                    read(['event', 'consume', 'drive.notice.comment_add_v1', '--dry-run'], signal),
                });
                watch = createDocWatch(host, connectionId, identity);
                priority = createMessagePriority(host, connectionId, identity);
                for (const { id: groupId } of sources) {
                  let checkpointRevision: number | null = null;
                  async function saveBatch(
                    checkpoint: JsonValue,
                    signal: AbortSignal,
                    events: readonly Event[] = [],
                  ) {
                    if (!host.loadCheckpointVersion || groupId !== 'im') {
                      if (events.length) await host.publishBatch(events);
                      await host.saveCheckpoint(connectionId, checkpoint, groupId, signal);
                      return;
                    }
                    const batchId = events.length
                      ? createHash('sha256')
                          .update(
                            JSON.stringify([
                              checkpointRevision,
                              events.map(({ request_id }) => request_id),
                            ]),
                          )
                          .digest('hex')
                      : undefined;
                    const receipts = await host.publishBatch(events, {
                      groupId,
                      checkpoint,
                      expectedRevision: checkpointRevision,
                      ...(batchId ? { batchId } : {}),
                      signal,
                    });
                    checkpointRevision = (checkpointRevision ?? 0) + 1;
                    return receipts;
                  }
                  const worker = createChannelWorker({
                    url: new URL('./collection-worker.js', import.meta.url),
                    reportSyncStatus: (status, kind) => host.reportSyncStatus?.(status, kind),
                    async request(op, args, { signal }) {
                      signal.throwIfAborted();
                      if (op === 'checkpoint') {
                        if (groupId !== 'im' || !host.loadCheckpointVersion)
                          return host.loadCheckpoint(connectionId, groupId);
                        const state = await host.loadCheckpointVersion(connectionId, groupId);
                        checkpointRevision = state?.revision ?? null;
                        return state?.checkpoint ?? null;
                      }
                      if (op === 'cli') return read(args as string[], signal);
                      if (op === 'priority' && groupId === 'im') return priority.read();
                      if (op === 'watch' && groupId === 'docs') return watch.list();
                      if (groupId === 'docs' && op === 'pendingNotices') return notices.pending();
                      throw new ChannelError('unsupported');
                    },
                    async commit(value, { signal }) {
                      signal.throwIfAborted();
                      const entry = value as
                        | { event: Event }
                        | { events: Event[]; checkpoint?: JsonValue }
                        | { checkpoint: JsonValue }
                        | { noticeId: string };
                      if ('event' in entry) return host.publish(entry.event);
                      if ('events' in entry)
                        return entry.checkpoint === undefined
                          ? host.publishBatch(entry.events)
                          : saveBatch(entry.checkpoint, signal, entry.events);
                      if ('checkpoint' in entry) return saveBatch(entry.checkpoint, signal);
                      if ('noticeId' in entry && groupId === 'docs')
                        return notices.ack(entry.noticeId, signal);
                      throw new ChannelError('invalid_input');
                    },
                  });
                  workers.set(groupId, worker);
                  worker.start(
                    {
                      intervalMs: 60_000,
                      timing: 'after-completion',
                      input: () => {
                        if (groupId === 'docs') {
                          notices.refresh();
                          if (!drainingNotices) {
                            drainingNotices = worker
                              .run(
                                { groupId: 'notices', identity },
                                { groupId: 'notices', signal: host.signal, progress() {} },
                              )
                              .catch(() => {
                                /* The SDK reports failures as background diagnostics. */
                              })
                              .finally(() => {
                                drainingNotices = undefined;
                              });
                          }
                        }
                        return { groupId, identity, connectedAt };
                      },
                    },
                    { groupId, signal: host.signal, progress() {} },
                  );
                }
              },
              async stop() {
                await Promise.all([
                  ...Array.from(workers.values(), (worker) => worker.close()),
                  notices?.close(),
                ]);
              },
              async sync(run) {
                const worker = run && workers.get(run.groupId);
                if (!worker) throw new ChannelError('invalid_input');
                await worker.sync();
              },
              async handleHttp(method, path, request) {
                if (method === 'GET' && path === '/notices') return { body: notices.state() };
                if (path === '/message-priority' || path.startsWith('/message-priority/'))
                  return priority.handleHttp(method, path, request);
                return watch.handleHttp(method, path, request);
              },
              async deliver() {
                throw new ChannelError('unsupported');
              },
            };
          },
        },
      },
    });
  },
};
