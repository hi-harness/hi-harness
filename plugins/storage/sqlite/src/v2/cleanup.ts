import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { dataScopeKey } from '@hh/contracts';
import {
  inspectPrivateCleanupFiles,
  privateFileAllocationReceipt,
  readPrivateBytesFile,
  removeIdentifiedPrivateFiles,
} from '@hh/fs';
import type {
  StorageCleanupContext,
  StorageCleanupFile,
  StorageFileCleanup,
} from '@hh/storage/backend';
import { z } from 'zod';
import { sqliteV2AgentDomains, sqliteV2Files } from './layout.js';

const sharedName = sqliteV2Files.shared.name;
const registrationName = 'layout-reservation';
const selectorName = 'layout.json';
const paDirectory = /^pa-[0-9a-f]{64}$/;
const layoutDirectory = /^layout-[0-9a-f-]{36}$/;
const marker = (name: string) => '.' + name + '.ownership';
const sqliteFiles = (main: string) =>
  [main + '-wal', main + '-shm', main + '-journal', main, marker(main)] as const;
const metadataNames = [registrationName, marker(registrationName), selectorName];
const splitNames = sqliteV2AgentDomains.flatMap((domain) =>
  sqliteFiles(sqliteV2Files[domain].name),
);

const row = z.object({
  tenant: z.string(),
  account: z.string(),
  agent: z.string(),
  file_keys: z.string(),
});
const keys = z.strictObject({
  core: z.string().min(1),
  events: z.string().min(1),
  conversations: z.string().min(1),
  stats: z.string().min(1),
  memory: z.string().min(1),
});

type Target = ReturnType<typeof targetFor>;
type FileGroup = {
  readonly prefix: string;
  readonly segments: readonly string[];
  readonly names: readonly string[];
};

function targetFor(context: StorageCleanupContext) {
  const directory = basename(dirname(context.expectedIdentity.location));
  const instance = ['db', 'instances', context.instanceId];
  const segments = [...instance, directory];
  if (
    context.formerPrimary ||
    !context.provisionOperationId ||
    !/^standard-sqlite-v?2-(?!000)[0-9]{3}$/.test(context.instanceId) ||
    !layoutDirectory.test(directory) ||
    context.expectedIdentity.location !== join(context.dataRoot, ...segments, sharedName)
  )
    throw new Error('Invalid SQLite v2 cleanup target');
  const operationId = context.provisionOperationId;
  return { context, instance, segments, directory, operationId };
}

function groupFor(target: Target, prefix: string): FileGroup {
  if (prefix === 'instance') return { prefix, segments: target.instance, names: metadataNames };
  if (prefix === 'layout')
    return { prefix, segments: target.segments, names: sqliteFiles(sharedName) };
  if (!paDirectory.test(prefix)) throw new Error('Invalid SQLite v2 cleanup PA directory');
  return { prefix, segments: [...target.segments, prefix], names: splitNames };
}

function assertProtected(target: Target, group: FileGroup, files: readonly StorageCleanupFile[]) {
  const { context } = target;
  if (
    context.protectedIdentities.some(({ location, fileKey }) =>
      files.some(
        (file) =>
          location === join(context.dataRoot, ...group.segments, file.name) ||
          file.fileKey === fileKey,
      ),
    )
  )
    throw new Error('SQLite v2 cleanup aliases active storage');
}

function selectFile(files: readonly StorageCleanupFile[], name: string, fileKey?: string) {
  const file = files.find((entry) => entry.name === name);
  if (!file || (fileKey !== undefined && file.fileKey !== fileKey))
    throw new Error('SQLite v2 cleanup file identity changed');
  return file;
}

function receiptContents(target: Target, group: FileGroup, files: readonly StorageCleanupFile[]) {
  const body = (name: string, id: string, expected?: string) => {
    const file = selectFile(files, name, expected);
    selectFile(files, marker(name));
    return privateFileAllocationReceipt(id, {
      location: join(target.context.dataRoot, ...group.segments, name),
      fileKey: file.fileKey,
    });
  };
  if (group.prefix === 'instance') {
    selectFile(files, selectorName);
    return {
      [marker(registrationName)]: body(registrationName, target.operationId),
      [selectorName]:
        JSON.stringify({
          directory: target.directory,
          operationId: target.operationId,
          fileKey: target.context.expectedIdentity.fileKey,
        }) + '\n',
    };
  }
  if (group.prefix === 'layout') {
    return {
      [marker(sharedName)]: body(
        sharedName,
        target.operationId,
        target.context.expectedIdentity.fileKey,
      ),
    };
  }
  const operationId = target.operationId + ':' + group.prefix;
  return Object.fromEntries(
    sqliteV2AgentDomains.map((domain) => {
      const name = sqliteV2Files[domain].name;
      return [marker(name), body(name, operationId)];
    }),
  );
}

async function inspectGroup(target: Target, group: FileGroup) {
  const { dataRoot } = target.context;
  const files = await inspectPrivateCleanupFiles(dataRoot, group.segments, group.names);
  assertProtected(target, group, files);
  for (const [name, contents] of Object.entries(receiptContents(target, group, files))) {
    const receipt = await readPrivateBytesFile(join(dataRoot, ...group.segments, name), 8192);
    if (!receipt || Buffer.from(receipt.bytes).toString('utf8') !== contents)
      throw new Error('SQLite v2 cleanup ownership receipt changed');
  }
  return files;
}

function captured(group: FileGroup, files: readonly StorageCleanupFile[]) {
  return files.map(({ name, fileKey }) => ({ name: group.prefix + '--' + name, fileKey }));
}

export const sqliteV2Cleanup: StorageFileCleanup = {
  acceptsRetirementInventory: true,
  async inspect(config, context) {
    if (Object.keys(config).length) throw new Error('Invalid managed SQLite v2 configuration');
    const target = targetFor(context);
    const instance = groupFor(target, 'instance');
    const layout = groupFor(target, 'layout');
    const layoutFiles = await inspectGroup(target, layout);
    const inventory = [
      ...captured(instance, await inspectGroup(target, instance)),
      ...captured(layout, layoutFiles),
    ];
    const url = pathToFileURL(context.expectedIdentity.location);
    url.searchParams.set('mode', 'ro');
    // Closed, checkpointed files have no WAL to read. Prevent the inspection itself
    // from creating WAL sidecars that were not present in the retirement proof.
    if (!layoutFiles.some(({ name }) => name === sharedName + '-wal'))
      url.searchParams.set('immutable', '1');
    const db = new DatabaseSync(url, { readOnly: true });
    try {
      const agents = db.prepare(
        'SELECT tenant, account, agent, file_keys FROM hh_storage_v2_agents',
      );
      for (const entry of agents.iterate()) {
        const { tenant, account, agent, file_keys } = row.parse(entry);
        const scope = dataScopeKey({ tenantId: tenant, accountId: account, agentId: agent });
        const group = groupFor(target, 'pa-' + createHash('sha256').update(scope).digest('hex'));
        const expected = keys.parse(JSON.parse(file_keys));
        const files = await inspectGroup(target, group);
        for (const domain of sqliteV2AgentDomains)
          selectFile(files, sqliteV2Files[domain].name, expected[domain]);
        inventory.push(...captured(group, files));
      }
    } finally {
      db.close();
    }
    const after = await inspectGroup(target, layout);
    if (JSON.stringify(after) !== JSON.stringify(layoutFiles))
      throw new Error('SQLite v2 cleanup inventory changed while inspecting it');
    return inventory;
  },
  async remove(config, context, files) {
    if (Object.keys(config).length) throw new Error('Invalid managed SQLite v2 configuration');
    const target = targetFor(context);
    const byGroup = new Map<string, StorageCleanupFile[]>();
    for (const file of files) {
      const separator = file.name.indexOf('--');
      if (separator <= 0) throw new Error('Invalid SQLite v2 cleanup file');
      const prefix = file.name.slice(0, separator);
      const entries = byGroup.get(prefix) ?? [];
      entries.push({ name: file.name.slice(separator + 2), fileKey: file.fileKey });
      byGroup.set(prefix, entries);
    }
    if (!byGroup.has('instance') || !byGroup.has('layout'))
      throw new Error('SQLite v2 cleanup inventory missing metadata');
    // Remove domain files first. An interrupted operation can resume from the durable file list.
    const order = [...byGroup.keys()].filter((prefix) => paDirectory.test(prefix));
    order.push('layout', 'instance');
    if (order.length !== byGroup.size) throw new Error('Invalid SQLite v2 cleanup inventory');
    for (const prefix of order) {
      const group = groupFor(target, prefix);
      const entries = byGroup.get(prefix)!;
      assertProtected(target, group, entries);
      await removeIdentifiedPrivateFiles(
        context.dataRoot,
        group.segments,
        group.names,
        context.operationId,
        entries,
        receiptContents(target, group, entries),
      );
    }
  },
};
