import { singleApplication } from '@hh/plugin-sdk';
import { resolve } from 'node:path';
import { z } from 'zod';
import { readTextFile } from '@hh/fs';
import { createCredentialBroker, createRuntimeSecretStore } from '@hh/credentials';
import type { ChannelPluginFactory } from '@hh/plugin-sdk';
import { createGmailChannel } from './channel.js';
import { createGoogleOAuthProvider, parseGoogleDesktopClient } from './oauth.js';
import { desktop } from './desktop.js';

const configSchema = z.strictObject({
  connectionId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  oauthClientFile: z
    .string()
    .min(1)
    .refine((value) => Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value)),
  // Accept existing ingestion files..
  keychainHelper: z.string().optional(),
  initialAfter: z.iso.datetime({ offset: true }),
  labelId: z.string().min(1),
});
export const channelPlugin: ChannelPluginFactory = {
  id: 'gmail',
  desktop,
  async configure(value, { baseDirectory, request }) {
    const config = configSchema.parse(value);
    let client: ReturnType<typeof parseGoogleDesktopClient>;
    try {
      client = parseGoogleDesktopClient(
        JSON.parse(await readTextFile(resolve(baseDirectory, config.oauthClientFile))),
      );
    } catch {
      // JSON parse errors can quote application secrets; only expose the safe boundary error.
      throw new Error('cannot_load_google_desktop_client');
    }
    const broker = createCredentialBroker({
      secrets: createRuntimeSecretStore(resolve(baseDirectory, 'auth/gmail.json')),
      providers: [createGoogleOAuthProvider(client)],
    });
    const forOwner = (context: typeof request) =>
      createGmailChannel({
        accessToken: (force, scopes) =>
          broker.accessToken(
            context,
            broker.reference(context, 'gmail', config.connectionId),
            force,
            scopes,
          ),
        initialAfter: config.initialAfter,
        labelId: config.labelId,
      });
    return singleApplication({
      registration: {
        connectionId: config.connectionId,
        syncGroups: [{ id: 'default', sourceIds: ['gmail'] }],
        plugin: { ...forOwner(request), create: (host) => forOwner(host.request).create(host) },
        authorization: {
          begin: (context, signal) =>
            broker.beginAuthorization(
              context,
              {
                provider: 'gmail',
                connectionId: config.connectionId,
              },
              signal,
            ),
          status: async (_context, flowId) => broker.flowStatus(flowId),
          revoke: (context) =>
            broker.revoke(context, broker.reference(context, 'gmail', config.connectionId)),
        },
      },
      close: () => broker.close(),
    });
  },
};
