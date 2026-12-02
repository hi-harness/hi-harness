import { presentation } from './presentation.js';
import { ChannelError, type PluginManifest } from '@hh/contracts';
import { createChannelWorker, type ChannelPluginDefinition } from '@hh/plugin-sdk';
import { createGmailClient } from './client.js';
import { gmailToolDefinitions, invokeGmailTool } from './tools.js';
import type { GmailChannelOptions } from './api.js';
import { googleEndpoints, validateEndpoints } from './http.js';
import type { GmailCollectionCommit } from './collection.js';

export const manifest = {
  id: 'gmail',
  name: 'Gmail 邮箱',
  description: '连接 Gmail 邮箱，同步邮件，并提供邮件搜索、读取与发送能力。',
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: { name: 'Gmail', description: 'Connect to Gmail to sync, search, read, and send email.' },
    },
  },
  kind: 'channel',
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

export function createGmailChannel(options: GmailChannelOptions): ChannelPluginDefinition {
  const endpoints = options.endpoints ?? googleEndpoints;
  validateEndpoints(endpoints);
  const start = Date.parse(options.initialAfter);
  if (!Number.isFinite(start) || !options.labelId) throw new Error('gmail_source_scope_required');
  return {
    manifest,
    presentation,
    tools: gmailToolDefinitions,
    async create(host) {
      let connectionId: string | undefined;
      let account: string | undefined;
      const worker = createChannelWorker({
        url: new URL('./collection-worker.js', import.meta.url),
        reportSyncStatus: (status, kind) => host.reportSyncStatus?.(status, kind),
        async request(operation, input, { signal }) {
          signal.throwIfAborted();
          if (operation === 'checkpoint') return host.loadCheckpoint(connectionId!);
          if (operation !== 'accessToken') throw new ChannelError('unsupported');
          const { forceRefresh, requiredScopes } = input as {
            forceRefresh?: boolean;
            requiredScopes?: readonly string[];
          };
          return options.accessToken(forceRefresh, requiredScopes);
        },
        async commit(input, { signal }) {
          signal.throwIfAborted();
          const value = input as GmailCollectionCommit;
          if ('event' in value) await host.publish(value.event);
          else if ('checkpoint' in value)
            await host.saveCheckpoint(connectionId!, value.checkpoint, undefined, signal);
          else account = value.account;
        },
      });
      return {
        invokeTool: (name, input) =>
          invokeGmailTool(
            createGmailClient(
              options,
              endpoints,
              AbortSignal.any([host.signal, AbortSignal.timeout(60_000)]),
            ),
            name,
            input,
          ),
        capabilities: () => ({ ingress: ['poll'], outbound: false, resumable: true }),
        account: () => account,
        async start(connection) {
          await options.accessToken();
          connectionId = connection.connectionId;
          worker.start(
            {
              intervalMs: 60_000,
              timing: 'after-completion',
              input: () => ({
                initialAfter: options.initialAfter,
                labelId: options.labelId,
                endpoints,
              }),
            },
            { groupId: 'default', signal: host.signal, progress: () => {} },
          );
        },
        async stop() {
          await worker.close();
          connectionId = undefined;
        },
        async deliver() {
          throw new ChannelError('unsupported');
        },
        sync() {
          return worker.sync();
        },
      };
    },
  };
}
