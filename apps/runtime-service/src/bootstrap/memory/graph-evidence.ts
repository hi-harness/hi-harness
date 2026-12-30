import type { MemoryDocument } from '@hi-harness/memory/generation';
import type { ConversationSnapshot } from '@hi-harness/contracts';
import type { MemoryFact, MemoryRecallItem, PromptMemoryRecall } from '@hi-harness/contracts';
import type { GraphEvidenceCandidates } from '@hi-harness/memory';

// Host-only marker: plugin text cannot opt out of clipping or claim a local citation.
export const graphEvidence = Symbol('graphEvidence');
export interface CitedFacts {
  facts: ReturnType<typeof citation>[];
  relation?: string | undefined;
  originalMessages?: {
    path: string;
    conversationId: string;
    messageId: string;
    role: string;
    text: string;
    start: number;
    end: number;
  }[];
}
type LocalItem = PromptMemoryRecall['items'][number] &
  Partial<Pick<MemoryRecallItem, 'chunkId' | 'revision' | 'sourceSpan' | 'headingPath'>> & {
    [graphEvidence]?: CitedFacts;
  };

export interface LocalRecall extends PromptMemoryRecall {
  items: readonly LocalItem[];
  targetConversationId?: string;
  documents?: ReadonlyMap<string, MemoryDocument>;
  readMessage?: (
    conversationId: string,
    messageId: string,
  ) => Promise<Pick<ConversationSnapshot, 'messages' | 'conversations'>>;
  graph?: GraphEvidenceCandidates & { maxContentChars: number };
}

function citation(fact: MemoryFact) {
  return {
    statement: fact.statement,
    status: fact.status,
    polarity: fact.polarity,
    condition: fact.condition,
    time: fact.time?.literal,
    mentionedAt: fact.mentionedAt,
    path: 'local/' + fact.memoryId,
    revision: fact.revision,
    quotes: fact.quotes,
  };
}

function covers(item: LocalItem, fact: MemoryFact) {
  const span = item.sourceSpan;
  return (
    item.memoryId === fact.memoryId &&
    (!item.chunkId || item.chunkId === fact.chunkId) &&
    item.revision === fact.revision &&
    span &&
    fact.quotes.length > 0 &&
    fact.quotes.every(
      (q) =>
        q.start >= span.start &&
        q.end <= span.end &&
        q.text.length > 0 &&
        item.content.slice(q.start - span.start, q.end - span.start) === q.text,
    )
  );
}

/** Both inputs have passed conversation projection. Apply profile exclusions to
 * every member before considering a path, including evidence from another memory. */
export function selectLocalRecall(
  local: LocalRecall,
  excluded: ReadonlySet<string>,
  topK: number,
): PromptMemoryRecall {
  const raw = local.items
    .filter((item) => !item.memoryId || !excluded.has(item.memoryId))
    .slice(0, topK);
  const {
    graph,
    targetConversationId: _target,
    documents: _docs,
    readMessage: _read,
    ...recall
  } = local;
  if (!graph) return { ...recall, items: raw };
  const { sources, maxChunksPerMemory } = graph;
  const paths = graph.groups.filter(
    (group) =>
      group.evidence.length === group.hops &&
      group.evidence.every(
        (f) =>
          !excluded.has(f.memoryId) &&
          sources.some(
            (s) => s.chunkId === f.chunkId && s.source.kind !== 'original' && covers(s, f),
          ),
      ),
  );
  if (!paths.length) return { ...recall, items: raw };

  const items: LocalItem[] = [];
  const used = new Set<string>();
  const seedItems = new Map<string, number>();
  const chunks = new Map<string, Set<string>>();
  let remaining = graph.maxContentChars;
  // Reserve both endpoints atomically. A second fact from the same chunk
  // consumes character budget but does not consume another chunk slot.
  function reserve(
    entries: readonly { memoryId?: string | undefined; chunkId?: string | undefined }[],
  ) {
    const changed = new Map<string, Set<string>>();
    for (const { memoryId, chunkId } of entries) {
      if (!memoryId) continue;
      const ids = changed.get(memoryId) ?? new Set(chunks.get(memoryId));
      ids.add(chunkId ?? 'item:' + items.length);
      if (ids.size > maxChunksPerMemory) return false;
      changed.set(memoryId, ids);
    }
    for (const [id, ids] of changed) chunks.set(id, ids);
    return true;
  }
  function take(item: LocalItem, facts: MemoryFact[]) {
    if (
      items.length >= topK ||
      item.content.length > remaining ||
      !reserve(item[graphEvidence] ? facts : [item])
    )
      return;
    if (item[graphEvidence] && facts.length === 1) seedItems.set(facts[0]!.factId, items.length);
    items.push(item);
    remaining -= item.content.length;
    for (const f of facts) used.add(f.factId);
  }
  function bundle(facts: MemoryFact[], relation?: string): LocalItem {
    const head = facts[0]!;
    const evidence = { facts: facts.map(citation), relation };
    return {
      memoryId: head.memoryId,
      revision: head.revision,
      headingPath: sources.find((s) => s.chunkId === head.chunkId && s.memoryId === head.memoryId)!
        .headingPath,
      sourceSpan: { start: head.quotes[0]!.start, end: head.quotes[0]!.end },
      ...(head.mentionedAt ? { occurredAt: head.mentionedAt.slice(0, 10) } : {}),
      content: JSON.stringify(evidence),
      [graphEvidence]: evidence,
    };
  }
  // Reuse a compact citation when it covers a returned passage. A partial
  // passage cannot stand in for a quote outside the returned span.
  const singles = paths.filter((p) => p.hops === 1).map((p) => p.evidence[0]!);
  // Keep the original rank and reserve enough space for every remaining hit.
  // Even a short memory can carry a citation if its metadata fits the slack.
  let reserved = raw.reduce((sum, item) => sum + item.content.length, 0);
  for (const item of raw) {
    reserved -= item.content.length;
    const matches = singles.filter((f) => !used.has(f.factId) && covers(item, f));
    // Do not spend the excerpt budget repeating the same quote for several
    // statements. Each distinct group of ranges keeps its best ranked fact.
    const ranges = new Set<string>();
    const unique = matches.filter((f) => {
      const key = JSON.stringify(f.quotes.map((q) => [q.start, q.end]));
      if (ranges.has(key)) return false;
      ranges.add(key);
      return true;
    });
    const compact = unique.length ? bundle(unique) : undefined;
    if (compact && compact.content.length + reserved <= remaining) take(compact, unique);
    else take(item, matches);
    for (const f of matches) used.add(f.factId);
  }
  // Add a path only if the whole chain and its provenance fit.
  for (const group of paths) {
    const facts = [...group.evidence];
    if (facts.every((f) => used.has(f.factId))) continue;
    const [seed, neighbour] = facts;
    const index = seed && seedItems.get(seed.factId);
    // Share an already packed seed instead of paying for a second copy or
    // evicting another direct result. Both quotes still travel together.
    if (index !== undefined && neighbour && !used.has(neighbour.factId)) {
      const combined = bundle(facts, group.links[0]?.type);
      const delta = combined.content.length - items[index]!.content.length;
      if (delta > remaining || !reserve([neighbour])) continue;
      items[index] = combined;
      remaining -= delta;
      used.add(neighbour.factId);
      seedItems.delete(seed!.factId);
      continue;
    }
    if (items.length < topK) take(bundle(facts, group.links[0]?.type), facts);
  }
  return { ...recall, items };
}

// Bound foreground work even for memories merged from a long history.
const maxSourceCandidates = 32;

// A generation quote supports the indexed document. It need not entail every
// fact extracted from it, so attach it by path outside the fact's own quotes.
export async function selectChatRecall(
  local: LocalRecall,
  excluded: ReadonlySet<string>,
  topK: number,
): Promise<PromptMemoryRecall> {
  const selected = selectLocalRecall(local, excluded, topK);
  const { graph, documents, readMessage } = local;
  if (!graph || !documents?.size || !readMessage) return selected;
  const items: LocalItem[] = [...selected.items];
  let remaining = graph.maxContentChars - items.reduce((sum, i) => sum + i.content.length, 0);
  const reads = new Map<string, Awaited<ReturnType<typeof readMessage>>>();
  for (const [index, item] of items.entries()) {
    let evidence = item[graphEvidence];
    if (!evidence) continue;
    for (const path of new Set(evidence.facts.map((f) => f.path))) {
      const doc = documents.get(path.slice('local/'.length));
      if (!doc || doc.origin !== 'memory-compress') continue;
      const sources = new Map(
        doc.sources.slice(0, maxSourceCandidates).map((s) => [s.sourceId, s]),
      );
      for (const { sourceId, quote } of doc.evidence.slice(0, maxSourceCandidates)) {
        if (!sourceId.startsWith('message:') || !quote.trim() || quote.length > remaining) continue;
        const messageId = sourceId.slice('message:'.length);
        const source = sources.get(sourceId);
        if (
          !messageId ||
          !source?.conversationId ||
          (doc.applicability !== 'user' && source.conversationId !== local.targetConversationId) ||
          source.goalId ||
          (source.origin && source.origin !== 'session') ||
          (source.role !== 'user' && source.role !== 'assistant') ||
          !source.text.includes(quote)
        )
          continue;
        const { conversationId, role } = source;
        const key = JSON.stringify([conversationId, messageId]);
        let snapshot = reads.get(key);
        if (!snapshot) {
          if (reads.size >= topK) continue;
          snapshot = await readMessage(conversationId, messageId);
          reads.set(key, snapshot);
        }
        const view = snapshot.conversations.find((c) => c.conversationId === conversationId);
        if (!view || view.goalId || view.purpose === 'goal') continue;
        const live = snapshot.messages.find(
          (m) => m.messageId === messageId && m.conversationId === conversationId,
        );
        if (
          !live ||
          (live.origin && live.origin !== 'session') ||
          live.transcriptOnly ||
          live.cardResponse ||
          live.userInputReply ||
          (live.displayText !== undefined && !live.displayText.includes(quote)) ||
          live.role !== role ||
          live.createdAt !== source.sourceTime
        )
          continue;
        const start = live.text.indexOf(quote);
        if (start < 0) continue;
        const original = {
          path,
          conversationId,
          messageId,
          role,
          text: quote,
          start,
          end: start + quote.length,
        };
        const next: CitedFacts = {
          ...evidence,
          originalMessages: [...(evidence.originalMessages ?? []), original],
        };
        const content = JSON.stringify(next);
        const delta = content.length - items[index]!.content.length;
        if (delta > remaining) continue;
        remaining -= delta;
        evidence = next;
        items[index] = { ...item, content, [graphEvidence]: next };
        break;
      }
    }
  }
  return { ...selected, items };
}
