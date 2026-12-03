import type { StorageCleanupFile, StorageFileCleanup, StorageCleanupContext } from './backend.js';
import type { StorageCleanupMutation, StorageLayout } from './layout.js';
import type { RetiredStorageRecord, StorageRetirementRequest } from './retirement.js';
import { isStorageOperationName } from './storage-control-state.js';

type CleanupRequest = StorageRetirementRequest;

export type StorageCleanupRecord = CleanupRequest &
  (
    | { readonly state: 'pending'; readonly files: readonly StorageCleanupFile[] }
    | { readonly state: 'done' }
  );

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readStorageCleanupRecord(value: unknown): StorageCleanupRecord {
  if (
    !isRecord(value) ||
    !isStorageOperationName(value.targetId) ||
    !isStorageOperationName(value.operationId) ||
    typeof value.expectedRevision !== 'number' ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 1
  )
    throw new Error('Invalid storage cleanup operation');
  const { targetId, operationId, expectedRevision, state } = value;
  if (state === 'done') return { targetId, operationId, expectedRevision, state };
  if (state !== 'pending') throw new Error('Invalid storage cleanup intent');
  return {
    targetId,
    operationId,
    expectedRevision,
    state,
    files: readStorageCleanupFiles(value.files),
  };
}

export function readStorageCleanupFiles(value: unknown): StorageCleanupFile[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error('Invalid storage cleanup files');
  const files = value.map((file: unknown) => {
    if (
      !isRecord(file) ||
      typeof file.name !== 'string' ||
      !/^[a-zA-Z0-9_.-]{1,160}$/.test(file.name) ||
      file.name === '.' ||
      file.name === '..' ||
      typeof file.fileKey !== 'string' ||
      !file.fileKey.length ||
      file.fileKey.length > 4096
    )
      throw new Error('Invalid storage cleanup file');
    return { name: file.name, fileKey: file.fileKey };
  });
  if (
    new Set(files.map(({ name }) => name)).size !== files.length ||
    new Set(files.map(({ fileKey }) => fileKey)).size !== files.length
  )
    throw new Error('Duplicate storage cleanup file');
  return files;
}

export async function inspectRetiredStorage(
  retired: RetiredStorageRecord,
  capability: StorageFileCleanup,
  context: StorageCleanupContext,
) {
  const proof = retired.cleanupProof!;
  const files = await capability.inspect(proof.config, context);
  const captured = proof.files;
  if (
    files.some(({ name, fileKey }) =>
      captured
        ? !captured.some((file) => file.name === name && file.fileKey === fileKey)
        : fileKey !== proof.identity.fileKey,
    )
  )
    throw new Error('storage_cleanup_target_unavailable');
  return files;
}

export function storageCleanupTargetAvailable(layout: StorageLayout, id: string): boolean {
  return (
    !layout.pendingPublication &&
    layout.primaryStorageId !== id &&
    !layout.activeStorages.some((instance) => instance.id === id) &&
    !layout.synchronousStorageIds?.includes(id) &&
    !Object.hasOwn(layout.managedInstances ?? {}, id) &&
    !layout.replication?.targets.includes(id) &&
    !Object.hasOwn(layout.replication?.seeds ?? {}, id)
  );
}

function getCleanupOperation(layout: StorageLayout, request: CleanupRequest) {
  const existing = layout.cleanupOperations?.find(
    ({ targetId, operationId }) =>
      targetId === request.targetId || operationId === request.operationId,
  );
  if (
    existing &&
    (existing.targetId !== request.targetId ||
      existing.operationId !== request.operationId ||
      existing.expectedRevision !== request.expectedRevision)
  )
    throw new Error('storage_control_operation_conflict');
  return existing;
}

type CleanupAccess = (
  layout: StorageLayout,
  retired: RetiredStorageRecord,
) => Promise<{
  capability: StorageFileCleanup;
  context: Omit<StorageCleanupContext, 'operationId' | 'instanceId' | 'expectedIdentity'>;
}>;

async function requireCleanupAccess(
  layout: StorageLayout,
  request: CleanupRequest,
  access: CleanupAccess,
) {
  const retired = layout.retiredStorages?.find(({ id }) => id === request.targetId);
  const proof = retired?.cleanupProof;
  if (!retired || !proof || !storageCleanupTargetAvailable(layout, retired.id))
    throw new Error('storage_cleanup_target_unavailable');
  const { capability, context: activeContext } = await access(layout, retired);
  const context: StorageCleanupContext = {
    ...activeContext,
    instanceId: retired.id,
    operationId: request.operationId,
    ...(proof.provisionOperationId ? { provisionOperationId: proof.provisionOperationId } : {}),
    expectedIdentity: proof.identity,
  };
  return { retired, capability, config: proof.config, context };
}

export async function performStorageCleanup(
  mutate: StorageCleanupMutation,
  request: CleanupRequest,
  access: CleanupAccess,
): Promise<void> {
  const pending = await mutate(async (layout) => {
    if (!layout) throw new Error('storage_layout_missing');
    const existing = getCleanupOperation(layout, request);
    if (existing) return { value: existing.state === 'pending' };
    if (layout.configRevision !== request.expectedRevision)
      throw new Error('storage_config_revision_conflict');
    if (
      layout.publications?.some(
        ({ request: publication }) => publication.operationId === request.operationId,
      ) ||
      layout.storageCommands?.some(({ operationId }) => operationId === request.operationId) ||
      layout.retiredStorages?.some(({ operationId }) => operationId === request.operationId) ||
      layout.storageCreations?.some(({ operationId }) => operationId === request.operationId) ||
      layout.pendingPublication?.operationId === request.operationId
    )
      throw new Error('storage_control_operation_conflict');
    const { retired, capability, context } = await requireCleanupAccess(layout, request, access);
    const files = await inspectRetiredStorage(retired, capability, context);
    return {
      value: true,
      next: {
        ...layout,
        configRevision: layout.configRevision + 1,
        cleanupOperations: [
          ...(layout.cleanupOperations ?? []),
          { ...request, state: 'pending', files },
        ],
      },
    };
  });
  if (!pending) return;

  await mutate(async (layout) => {
    if (!layout) throw new Error('storage_layout_missing');
    const existing = getCleanupOperation(layout, request);
    if (!existing) throw new Error('storage_config_revision_conflict');
    if (existing.state === 'done') return { value: undefined };
    const { capability, config, context } = await requireCleanupAccess(layout, request, access);
    // The durable intent survives interruption during unlink or receipt publication.
    await capability.remove(config, context, existing.files);
    return {
      value: undefined,
      next: {
        ...layout,
        configRevision: layout.configRevision + 1,
        cleanupOperations: (layout.cleanupOperations ?? []).map((operation) =>
          operation.operationId === request.operationId ? { ...request, state: 'done' } : operation,
        ),
      },
    };
  });
}
