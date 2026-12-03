import { isAbsolute, join } from 'node:path';
import { readPrivateBytesFile, updatePrivateBytesFile, writePrivateTextFile } from '@hh/fs';
import {
  storageFormatKey,
  type StorageConnectionConfig,
  type StorageFormatKey,
} from './backend.js';

export { storageFormatKey } from './backend.js';

const maxLayoutBytes = 1024 * 1024;

export interface StorageInstanceConfiguration extends StorageFormatKey {
  readonly id: string;
  readonly formatComment: string;
  readonly config: StorageConnectionConfig;
}

export interface StorageLayout {
  readonly configRevision: number;
  readonly primaryStorageId: string;
  readonly activeStorages: readonly StorageInstanceConfiguration[];
}

export function nextStorageInstanceId(key: StorageFormatKey, existingIds: Iterable<string>) {
  const prefix = storageFormatKey(key) + '-';
  let serial = 0;
  for (const id of existingIds) {
    if (!id.startsWith(prefix)) continue;
    const suffix = id.slice(prefix.length);
    if (/^\d{3}$/.test(suffix)) serial = Math.max(serial, Number(suffix));
  }
  if (serial === 999) throw new Error('Storage format has exhausted its instance IDs');
  return prefix + String(serial + 1).padStart(3, '0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readInstance(value: unknown): StorageInstanceConfiguration {
  if (
    !isRecord(value) ||
    (value.type !== 'standard' && value.type !== 'auxiliary') ||
    typeof value.format !== 'string' ||
    typeof value.formatVersion !== 'number' ||
    typeof value.id !== 'string' ||
    typeof value.formatComment !== 'string' ||
    !value.formatComment.trim() ||
    !isRecord(value.config)
  )
    throw new Error('Invalid storage instance configuration');
  const key = storageFormatKey({
    type: value.type,
    format: value.format,
    formatVersion: value.formatVersion,
  });
  const prefix = key + '-';
  const suffix = value.id.slice(prefix.length);
  if (!value.id.startsWith(prefix) || !/^\d{3}$/.test(suffix) || suffix === '000')
    throw new Error('Storage instance ID does not match its format');
  return {
    id: value.id,
    type: value.type,
    format: value.format,
    formatVersion: value.formatVersion,
    formatComment: value.formatComment,
    config: value.config as StorageConnectionConfig,
  };
}

function parseLayout(bytes: Uint8Array | undefined): StorageLayout | undefined {
  if (bytes === undefined) return undefined;
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    !isRecord(value) ||
    typeof value.configRevision !== 'number' ||
    !Number.isSafeInteger(value.configRevision) ||
    value.configRevision < 1 ||
    typeof value.primaryStorageId !== 'string' ||
    !Array.isArray(value.activeStorages)
  )
    throw new Error('Invalid storage layout');
  const activeStorages = value.activeStorages.map(readInstance);
  if (new Set(activeStorages.map(({ id }) => id)).size !== activeStorages.length)
    throw new Error('Duplicate storage instance ID');
  const primary = activeStorages.find(({ id }) => id === value.primaryStorageId);
  if (primary?.type !== 'standard')
    throw new Error('Storage layout requires an active standard primary');
  return {
    configRevision: value.configRevision,
    primaryStorageId: value.primaryStorageId,
    activeStorages,
  };
}

interface StorageLayoutUpdate<Result> {
  readonly value: Result;
  readonly next?: StorageLayout;
}

export class StorageLayoutStore {
  readonly #path: string;
  readonly #published: string;

  constructor(dataRoot: string) {
    if (!isAbsolute(dataRoot)) throw new Error('Storage data root must be absolute');
    this.#path = join(dataRoot, 'db.json');
    this.#published = join(dataRoot, 'db', '.storage-layout-initialized');
  }

  async read(): Promise<StorageLayout | undefined> {
    return parseLayout((await readPrivateBytesFile(this.#path, maxLayoutBytes))?.bytes);
  }

  async hasPublishedLayout(): Promise<boolean> {
    return (await readPrivateBytesFile(this.#published, 100)) !== undefined;
  }

  async markPublishedLayout(): Promise<void> {
    if (!(await this.hasPublishedLayout())) await writePrivateTextFile(this.#published, '1\n');
  }

  async transact<Result>(
    update: (current: StorageLayout | undefined) => Promise<StorageLayoutUpdate<Result>>,
  ): Promise<Result> {
    let outcome: StorageLayoutUpdate<Result> | undefined;
    await updatePrivateBytesFile(this.#path, maxLayoutBytes, async (content) => {
      const current = parseLayout(content?.bytes);
      outcome = await update(current);
      if (outcome.next === undefined) return undefined;
      if (outcome.next.configRevision !== (current?.configRevision ?? 0) + 1)
        throw new Error('Storage layout revision must advance by one');
      const next = Buffer.from(JSON.stringify(outcome.next, null, 2) + '\n');
      parseLayout(next);
      return next;
    });
    if (!outcome) throw new Error('Storage layout transaction did not execute');
    return outcome.value;
  }

  compareAndSwap(
    expectedRevision: number,
    update: (current: StorageLayout) => Promise<Omit<StorageLayout, 'configRevision'>>,
  ): Promise<StorageLayout> {
    return this.transact(async (current) => {
      if (current?.configRevision !== expectedRevision)
        throw new Error('storage_config_revision_conflict');
      const next = { ...(await update(current)), configRevision: expectedRevision + 1 };
      return { value: next, next };
    });
  }
}
