import { performance } from 'node:perf_hooks';
import { tokenizeMemoryText } from './chunking.js';
import type { MemoryDocument, MemoryExistingContext, MemoryRequest } from './generation-api.js';
import {
  estimateMemoryInputTokens,
  estimatePackedSourceTokens,
  sourceReserve,
} from './generation-request.js';

const existingContextMaxBytes = 48_000;

function extractInputQueryText(input: unknown): string {
  if (input && typeof input === 'object') {
    const record = input as {
      events?: { text?: unknown }[];
      sessions?: { messages?: { text?: unknown }[] }[];
    };
    const parts: string[] = [];
    for (const session of record.sessions ?? []) {
      for (const message of session.messages ?? []) {
        if (typeof message.text === 'string' && message.text.trim()) parts.push(message.text);
      }
    }
    for (const event of record.events ?? []) {
      if (typeof event.text === 'string' && event.text.trim()) parts.push(event.text);
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return JSON.stringify(input);
}

function buildFilteredExistingContext(
  existing: MemoryExistingContext,
  memories: MemoryDocument[],
): MemoryExistingContext {
  const selected = new Set(memories.map((memory) => memory.memoryId));
  return {
    memories,
    superseded: Object.fromEntries(
      Object.entries(existing.superseded).filter(
        ([id, replacement]) => selected.has(id) && selected.has(replacement),
      ),
    ),
    conflicts: existing.conflicts.filter((conflict) =>
      conflict.memoryIds.every((id) => selected.has(id)),
    ),
    promotedIds: existing.promotedIds.filter((id) => selected.has(id)),
    user: existing.user,
    promotionEnabled: existing.promotionEnabled,
    attentionSources: existing.attentionSources ?? [],
    ignoreSources: existing.ignoreSources ?? [],
  };
}

export function compactExistingContextWithStats(
  existing: MemoryExistingContext,
  input: unknown,
  resident: readonly string[],
  relatedIds: readonly string[] = [],
  limit?: { request: MemoryRequest; inputBudget: number },
) {
  const startedAt = performance.now();
  const initialBytes = Buffer.byteLength(JSON.stringify(existing), 'utf8');
  // Account for the serialized wire representation, including the schema and environment.
  // A refresh must also leave room for the sources and lookback already packed in this batch.
  const available = limit
    ? limit.inputBudget - Math.max(sourceReserve, estimatePackedSourceTokens(limit.request))
    : Infinity;
  const fits = (existingContext: MemoryExistingContext) =>
    !limit ||
    estimateMemoryInputTokens({
      ...limit.request,
      existingContext,
      events: [],
      sessions: [],
      sessionContext: [],
    }) <= available;
  if (initialBytes <= existingContextMaxBytes && fits(existing)) {
    return {
      context: existing,
      compactedBytes: initialBytes,
      elapsedMs: performance.now() - startedAt,
      droppedCount: 0,
    };
  }
  // Legacy background fields can exhaust the byte cap on their own.
  if (
    Buffer.byteLength(JSON.stringify(buildFilteredExistingContext(existing, []))) >
    existingContextMaxBytes
  ) {
    existing = { ...existing, user: '', attentionSources: [], ignoreSources: [] };
  }
  const terms = new Set(tokenizeMemoryText(extractInputQueryText(input)));
  const relatedRank = new Map(relatedIds.map((id, rank) => [id, rank]));
  const residentSet = new Set(resident);
  const scored = existing.memories
    .map((memory, index) => {
      const docTerms = new Set(tokenizeMemoryText(`${memory.title}\n${memory.content}`));
      let matches = 0;
      for (const term of terms) if (docTerms.has(term)) matches++;
      const lexicalScore = terms.size > 0 ? matches / Math.sqrt(Math.max(1, docTerms.size)) : 0;
      const rank = relatedRank.get(memory.memoryId);
      const relatedScore = rank !== undefined ? 1000 / (10 + rank) : 0;
      return { memory, index, score: relatedScore + lexicalScore };
    })
    .sort(
      (a, b) =>
        Number(residentSet.has(b.memory.memoryId)) - Number(residentSet.has(a.memory.memoryId)) ||
        b.score - a.score ||
        b.memory.createdAt.localeCompare(a.memory.createdAt) ||
        a.index - b.index,
    );
  // Skip documents that cannot fit even without relational metadata. Verify the exact
  // size and token count on a ranked prefix, avoiding a full prompt encode per document.
  const memories: MemoryDocument[] = [];
  let bytes = Buffer.byteLength(JSON.stringify(buildFilteredExistingContext(existing, [])));
  for (const { memory } of scored) {
    const size = Buffer.byteLength(JSON.stringify(memory)) + (memories.length ? 1 : 0);
    if (bytes + size > existingContextMaxBytes) continue;
    memories.push(memory);
    bytes += size;
  }
  let low = 0;
  let high = memories.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = buildFilteredExistingContext(existing, memories.slice(0, mid));
    if (Buffer.byteLength(JSON.stringify(candidate)) <= existingContextMaxBytes && fits(candidate))
      low = mid;
    else high = mid - 1;
  }
  const context = buildFilteredExistingContext(existing, memories.slice(0, low));
  const compactedBytes = Buffer.byteLength(JSON.stringify(context), 'utf8');
  return {
    context,
    compactedBytes,
    elapsedMs: performance.now() - startedAt,
    droppedCount: Math.max(0, existing.memories.length - context.memories.length),
  };
}
