import type { MemoryFact, MemoryRecallItem, PromptMemoryRecall } from '@hi-harness/contracts';
import type { GraphEvidenceCandidates } from '@hi-harness/memory';

// Host-only marker: plugin text cannot opt out of clipping or claim a local citation.
export const graphEvidence = Symbol('graphEvidence');
export interface CitedFacts {
  facts: ReturnType<typeof citation>[];
  relation?: string | undefined;
}
type LocalItem = PromptMemoryRecall['items'][number] &
  Partial<Pick<MemoryRecallItem, 'revision' | 'sourceSpan' | 'headingPath'>> & {
    [graphEvidence]?: CitedFacts;
  };

export interface LocalRecall extends PromptMemoryRecall {
  items: readonly LocalItem[];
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
  const { graph, ...recall } = local;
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
  const counts = new Map<string, number>();
  let remaining = graph.maxContentChars;
  function take(item: LocalItem, ids: string[], facts: MemoryFact[]) {
    if (
      items.length >= topK ||
      item.content.length > remaining ||
      ids.some((id) => (counts.get(id) ?? 0) >= maxChunksPerMemory)
    )
      return;
    items.push(item);
    remaining -= item.content.length;
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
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
    const compact = matches.length ? bundle(matches) : undefined;
    const ids = item.memoryId ? [item.memoryId] : [];
    if (compact && compact.content.length + reserved <= remaining) take(compact, ids, matches);
    else take(item, ids, matches);
  }
  // Add a path only if the whole chain and its provenance fit.
  for (const group of paths) {
    if (items.length === topK) break;
    const facts = [...group.evidence];
    if (facts.every((f) => used.has(f.factId))) continue;
    take(bundle(facts, group.links[0]?.type), [...new Set(facts.map((f) => f.memoryId))], facts);
  }
  return { ...recall, items };
}
