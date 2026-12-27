import { useSyncExternalStore } from 'react';
import type { SidechatSummary } from '@hi-harness/contracts';

const STORAGE_KEY = 'hh.sidechat.settled';
const listeners = new Set<() => void>();
let loaded = false;
let overrides: Record<string, boolean> = {};

function loadOverrides(): Record<string, boolean> {
  if (loaded) return overrides;
  loaded = true;
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}');
    overrides = parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch (error) {
    console.warn('Could not load settled side chats', error);
  }
  return overrides;
}

export function getSettledOverrides(): Record<string, boolean> {
  return loadOverrides();
}

export function setSettledOverride(conversationId: string, settled: boolean) {
  overrides = { ...loadOverrides(), [conversationId]: settled };
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(overrides));
  } catch (error) {
    console.warn('Could not save settled side chats', error);
  }
  for (const listener of listeners) listener();
}

function subscribeSettledOverrides(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSettledOverrides(): Record<string, boolean> {
  return useSyncExternalStore(subscribeSettledOverrides, getSettledOverrides, getSettledOverrides);
}

export function isSidechatSettled(
  session: SidechatSummary,
  overrides: Record<string, boolean>,
  inboxReturnAt?: number,
): boolean {
  if (session.archived || session.status === 'running' || session.status === 'attention')
    return false;
  const override = overrides[session.conversationId];
  if (override !== undefined) return override;
  if (session.autoSettled) return true;
  if (inboxReturnAt !== undefined) return false;
  const ageMs = Date.now() - Date.parse(session.updatedAt ?? session.createdAt);
  return Number.isFinite(ageMs) && ageMs > 7 * 24 * 3600_000;
}
