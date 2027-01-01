import type {
  ConversationView,
  JsonValue,
  RuntimeModelSelection,
  RuntimePermission,
} from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';

// Main owns the PA default. Only an explicit choice creates a Goal override.
const collection = 'conversation-runtime-selection';
const sharedCollection = 'agent-runtime-selection';
const goalModelCollection = 'goal-runtime-model';
const inactivePermissions = 'agent-inactive-runtime-permissions';

export interface RuntimeSelection {
  profileId: string;
  model?: RuntimeModelSelection;
  permission?: RuntimePermission;
}

/** Two model selections address the same native configuration. */
export function sameModelSelection(
  left: RuntimeModelSelection | null | undefined,
  right: RuntimeModelSelection | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return (
    left.id === right.id &&
    left.provider === right.provider &&
    left.configurationId === right.configurationId &&
    left.accountProviderId === right.accountProviderId &&
    left.reasoningEffort === right.reasoningEffort
  );
}

type GoalModelSelection = Pick<RuntimeSelection, 'profileId' | 'model'>;

/** 当前权限随统一选择保存。切换时在同一事务中换出旧 Profile 的权限并取回新 Profile 的权限。 */
export async function selectRuntimePermission(
  tx: StorageTransaction,
  previous: ConversationView,
  profileId: string,
  requested: RuntimePermission | null | undefined,
): Promise<RuntimePermission | undefined> {
  if (previous.runtimeProfileId === profileId)
    return requested === undefined ? previous.runtimePermission : (requested ?? undefined);

  const independent = previous.purpose === 'goal' || previous.purpose === 'history';
  const store =
    previous.purpose === 'history'
      ? 'sidechat-inactive-runtime-permissions'
      : independent
        ? 'goal-inactive-runtime-permissions'
        : inactivePermissions;
  const key = (id: string) => (independent ? JSON.stringify([previous.conversationId, id]) : id);
  if (previous.runtimeProfileId && previous.runtimePermission) {
    const saved = await tx.get(store, key(previous.runtimeProfileId));
    await tx.put(store, {
      id: key(previous.runtimeProfileId),
      expectedRevision: saved?.revision ?? null,
      value: previous.runtimePermission,
    });
  }
  const saved = await tx.get<RuntimePermission>(store, key(profileId));
  if (saved) await tx.delete(store, key(profileId));
  return requested === undefined ? saved?.value : (requested ?? undefined);
}

/** Copy a saved choice only when creating a new sidechat. */
export async function initialSidechatPermission(
  tx: StorageTransaction,
  profileId: string,
  main?: ConversationView,
): Promise<RuntimePermission | undefined> {
  const current = await readAgentRuntimeSelection(tx, main);
  if (current?.profileId === profileId) return current.permission;
  return (await tx.get<RuntimePermission>(inactivePermissions, profileId))?.value;
}

export async function readRuntimeSelection(
  tx: StorageTransaction,
  conversationId: string,
): Promise<RuntimeSelection | undefined> {
  return (await tx.get<RuntimeSelection>(collection, conversationId))?.value;
}

export async function readGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
): Promise<GoalModelSelection | undefined> {
  return (await tx.get<GoalModelSelection>(goalModelCollection, conversationId))?.value;
}

export async function writeGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
  selection: GoalModelSelection,
): Promise<void> {
  const current = await tx.get<GoalModelSelection>(goalModelCollection, conversationId);
  await tx.put(goalModelCollection, {
    id: conversationId,
    expectedRevision: current?.revision ?? null,
    value: selection as unknown as JsonValue,
  });
}

export async function deleteGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
): Promise<void> {
  if (await tx.get(goalModelCollection, conversationId))
    await tx.delete(goalModelCollection, conversationId);
}

export async function readAgentRuntimeSelection(
  tx: StorageTransaction,
  main?: ConversationView,
): Promise<RuntimeSelection | undefined> {
  const shared = await tx.get<RuntimeSelection>(sharedCollection, 'default');
  if (shared || !main) return shared?.value;
  const legacy = await readRuntimeSelection(tx, main.conversationId);
  if (legacy || !main.runtimeProfileId) return legacy;
  return {
    profileId: main.runtimeProfileId,
    ...(main.runtimeModel ? { model: main.runtimeModel } : {}),
    ...(main.runtimePermission ? { permission: main.runtimePermission } : {}),
  };
}

/** The view as callers know it: the stored selection wins over fields left on an older view. */
export async function withRuntimeSelection(
  tx: StorageTransaction,
  view: ConversationView,
  main?: ConversationView,
): Promise<ConversationView> {
  const { runtimeProfileId: _p, runtimeModel: _m, runtimePermission: _l, ...rest } = view;
  const independent =
    view.purpose === 'goal' || view.purpose === 'history'
      ? await readRuntimeSelection(tx, view.conversationId)
      : undefined;
  if (view.purpose === 'history') {
    const selection = independent;
    return {
      ...(selection ? rest : view),
      runtimeProfileId: (selection?.profileId ??
        view.historySession?.profileId ??
        view.runtimeProfileId)!,
      ...(selection?.model ? { runtimeModel: selection.model } : {}),
      ...(selection?.permission ? { runtimePermission: selection.permission } : {}),
    };
  }
  // Some pre-selection databases contain a Goal view but no saved Main choice.
  const selection =
    independent ??
    (await readAgentRuntimeSelection(tx, main ?? view)) ??
    (view.purpose === 'goal' && main && view.runtimeProfileId
      ? await readAgentRuntimeSelection(tx, view)
      : undefined);
  if (!selection) return rest;
  const goalSelection =
    view.purpose === 'goal' && !independent
      ? await readGoalModelSelection(tx, view.conversationId)
      : undefined;
  const model =
    goalSelection && goalSelection.profileId === selection.profileId
      ? goalSelection.model
      : selection.model;
  return {
    ...rest,
    runtimeProfileId: selection.profileId,
    ...(model ? { runtimeModel: model } : {}),
    ...(selection.permission ? { runtimePermission: selection.permission } : {}),
  };
}

export async function writeRuntimeSelection(
  tx: StorageTransaction,
  selection: RuntimeSelection,
  conversationId?: string,
): Promise<void> {
  if (conversationId) {
    const current = await tx.get<RuntimeSelection>(collection, conversationId);
    await tx.put(collection, {
      id: conversationId,
      expectedRevision: current?.revision ?? null,
      value: selection as unknown as JsonValue,
    });
    return;
  }
  const current = await tx.get(sharedCollection, 'default');
  await tx.put(sharedCollection, {
    id: 'default',
    expectedRevision: current?.revision ?? null,
    value: selection as unknown as JsonValue,
  });
}

export function invalidModel(
  input: import('@hi-harness/runtime').DetachConversationModelsInput,
  profileId?: string,
  model?: RuntimeModelSelection,
) {
  return (
    !!model &&
    ((!!model.configurationId && input.ids.has(model.configurationId)) ||
      (!!profileId && !!input.isIncompatible?.(profileId, model)))
  );
}

/** Selection rows are owned here. Legacy view fields must be edited through ConversationRows. */
export async function clearInvalidModels(
  tx: StorageTransaction,
  views: ConversationView[],
  input: import('@hi-harness/runtime').DetachConversationModelsInput,
) {
  const shared = await tx.get<RuntimeSelection>(sharedCollection, 'default');
  const clearShared = invalidModel(input, shared?.value.profileId, shared?.value.model);
  if (shared && clearShared) {
    const { model: _model, ...value } = shared.value;
    await tx.put(sharedCollection, { id: shared.id, expectedRevision: shared.revision, value });
  }
  for (const name of [collection, goalModelCollection]) {
    let cursor: string | undefined;
    do {
      const page = await tx.list<RuntimeSelection>(name, { limit: 100, ...(cursor && { cursor }) });
      for (const row of page.items) {
        if (!invalidModel(input, row.value.profileId, row.value.model)) continue;
        if (name === goalModelCollection) await tx.delete(name, row.id);
        else {
          const { model: _model, ...value } = row.value;
          await tx.put(name, { id: row.id, expectedRevision: row.revision, value });
        }
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  for (const view of views)
    if (
      invalidModel(
        input,
        view.runtimeProfileId ?? view.historySession?.profileId,
        view.runtimeModel,
      )
    )
      delete view.runtimeModel;
  return clearShared;
}

export interface MissingModelTarget {
  profileId: string;
  conversationId?: string;
  independent: boolean;
  source: string;
  revision: number;
}

/** Re-read both the effective choice and its owner before filling an empty slot. */
export async function missingModelTarget(
  tx: StorageTransaction,
  view: ConversationView | undefined,
  main: ConversationView | undefined,
): Promise<MissingModelTarget | undefined> {
  const id = view?.conversationId;
  const override =
    id && (view.purpose === 'goal' || view.purpose === 'history')
      ? await tx.get<RuntimeSelection>(collection, id)
      : undefined;
  const independent = !!override || view?.purpose === 'history';
  const owner = independent ? view : (main ?? view);
  const shared = independent
    ? undefined
    : await tx.get<RuntimeSelection>(sharedCollection, 'default');
  const saved =
    override ??
    shared ??
    (owner && (await tx.get<RuntimeSelection>(collection, owner.conversationId)));
  const effective = view && (await withRuntimeSelection(tx, view, main));
  const profileId = effective?.runtimeProfileId ?? saved?.value.profileId;
  if (
    !profileId ||
    effective?.runtimeModel ||
    saved?.value.model ||
    (saved && saved.value.profileId !== profileId)
  )
    return;
  if (
    !independent &&
    view?.purpose === 'goal' &&
    (await readGoalModelSelection(tx, view.conversationId))?.profileId === profileId
  )
    return;
  const legacy = owner?.runtimeProfileId ? owner : view;
  const row = saved ?? (legacy && (await tx.get('conversation-views', legacy.conversationId)));
  if (!row) return;
  return {
    profileId,
    ...(id && { conversationId: id }),
    independent,
    source: JSON.stringify([
      shared ? sharedCollection : saved ? collection : 'conversation-views',
      row.id,
    ]),
    revision: row.revision,
  };
}
