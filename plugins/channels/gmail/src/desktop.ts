import { join, resolve } from 'node:path';
import { z } from 'zod';
import { readLocalConfigText, writePrivateTextFile } from '@hh/fs';
import type { ChannelDesktopSetup } from '@hh/plugin-sdk';
import { parseGoogleDesktopClient } from './oauth.js';

const applicationFile = 'channel-apps/gmail.json';
export const desktop: ChannelDesktopSetup = {
  async bundle(value, { baseDirectory, resources }) {
    if (value === undefined) return;
    const { oauthClientFile } = z.object({ oauthClientFile: z.string().min(1) }).parse(value);
    const client = parseGoogleDesktopClient(
      JSON.parse((await readLocalConfigText(resolve(baseDirectory, oauthClientFile)))!),
    );
    await writePrivateTextFile(
      join(resources, applicationFile),
      JSON.stringify({
        installed: {
          client_id: client.clientId,
          ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
        },
      }),
    );
  },
  async prepare(value, { directory, resources }) {
    const target = join(directory, applicationFile);
    const existing = await readLocalConfigText(target, { optional: true });
    const bundled =
      existing ?? (await readLocalConfigText(join(resources, applicationFile), { optional: true }));
    if (value === undefined && bundled === undefined) return undefined;
    if (bundled !== undefined) {
      parseGoogleDesktopClient(JSON.parse(bundled));
      if (existing === undefined) await writePrivateTextFile(target, bundled);
    }
    const configured =
      value === undefined
        ? {
            connectionId: 'gmail',
            oauthClientFile: target,
            initialAfter: new Date().toISOString(),
            labelId: 'INBOX',
          }
        : z.record(z.string(), z.json()).parse(value);
    delete configured['keychainHelper'];
    return configured;
  },
};
