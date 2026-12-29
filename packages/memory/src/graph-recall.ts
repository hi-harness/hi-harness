import { createHash } from 'node:crypto';
import {
  ApplicationError,
  type MemoryDateRange,
  type MemoryEvidenceGroup,
  type MemoryFact,
  type MemoryLinkType,
  type MemoryQueryAnalysis,
} from '@hi-harness/contracts';
import type { StoredMemoryFact, StoredMemoryFactHit } from './memory-api.js';
import { tokenizeMemoryText, visitMemoryTokens } from './chunking.js';
import { entityAliases, groundedPersonNames, normalizeEntityName } from './links.js';
import { contains, distanceDays, localDate, overlaps } from './time.js';
import { readStoredDocument } from './validation.js';

export interface FactPath {
  hits: readonly StoredMemoryFactHit[];
  score: number;
  group: MemoryEvidenceGroup;
}

const RRF_K = 10;
const SEEDS_PER_CHANNEL = 8;
const NEIGHBORS_PER_SEED = 5;
const MAX_PATHS = 12;
const MAX_TEMPORAL = 20;
const HOP_DECAY = 0.7;
const reciprocalRank = (index: number) => 1 / (RRF_K + index + 1);
const SEMANTIC_LINK = 0.8;
const TEMPORAL_LINK_DAYS = 3;
/** Generic concepts connect unrelated facts; they never bridge, as in the server evidence graph. */
const UNBRIDGEABLE = new Set([
  'CONCEPT:term',
  'CONCEPT:topic',
  'ACTOR:other',
  'CONCEPT:other',
  'RESOURCE:other',
]);

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0)
    throw new ApplicationError('unavailable', 'embedding_dimensions_mismatch');
  let dot = 0,
    an = 0,
    bn = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!,
      bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv))
      throw new ApplicationError('unavailable', 'invalid_embedding_vector');
    dot += av * bv;
    an += av * av;
    bn += bv * bv;
  }
  if (!an || !bn) throw new ApplicationError('unavailable', 'invalid_embedding_vector');
  return dot / Math.sqrt(an * bn);
}

/** A candidate can answer one part of a long query without matching every other part. */
export function bestQuerySimilarity(
  queries: readonly (readonly number[])[],
  candidate: readonly number[],
): number {
  let best = -Infinity;
  for (const query of queries) best = Math.max(best, cosine(query, candidate));
  return best;
}

/** Public fact; quotes are re-checked against the current stored original. */
export function publicFact(hit: StoredMemoryFactHit): MemoryFact {
  const { fact } = hit;
  const content = readStoredDocument(hit.document).content;
  for (const quote of fact.quotes)
    if (
      quote.start < hit.chunk.sourceSpan.start ||
      quote.end > hit.chunk.sourceSpan.end ||
      quote.end <= quote.start ||
      content.slice(quote.start, quote.end) !== quote.text
    )
      throw new ApplicationError('unavailable', 'invalid_graph_evidence');
  const entity = (ref: StoredMemoryFact['subject']) => ({
    name: ref.name,
    type: ref.type,
    subtype: ref.subtype,
  });
  return {
    memoryId: hit.memoryId,
    revision: hit.revision,
    chunkId: hit.chunk.chunkId,
    factId: fact.factId,
    statement: fact.statement,
    predicate: fact.predicate,
    subject: entity(fact.subject),
    ...(fact.object ? { object: entity(fact.object) } : {}),
    ...(fact.value === undefined ? {} : { value: fact.value }),
    polarity: fact.polarity,
    status: fact.status,
    ...(fact.condition === undefined ? {} : { condition: fact.condition }),
    ...(fact.time ? { time: fact.time } : {}),
    ...(fact.mentionedAt === undefined ? {} : { mentionedAt: fact.mentionedAt }),
    quotes: fact.quotes,
  };
}

export function bridges(fact: StoredMemoryFact): string[] {
  return [fact.subject, ...(fact.object ? [fact.object] : [])]
    .filter((ref) => !UNBRIDGEABLE.has(`${ref.type}:${ref.subtype}`))
    .map((ref) => ref.key);
}
/** Local keys embed their memory ID, so sharing one is already same-source evidence. */
function connected(a: StoredMemoryFact, b: StoredMemoryFact): boolean {
  const keys = new Set(bridges(a));
  return bridges(b).some((key) => keys.has(key));
}
export function factWhen(fact: StoredMemoryFact): Pick<MemoryDateRange, 'from' | 'to'> | undefined {
  if (fact.time?.range) return fact.time.range;
  const day = localDate(fact.mentionedAt);
  if (!day) return undefined;
  const next = new Date(Date.parse(day + 'T00:00:00.000Z') + 86_400_000).toISOString();
  return { from: day, to: next.slice(0, 10) };
}
/** Affirmed, unconditional, still-valid facts may lead to neighbours; others are terminal. */
function canContinue(fact: StoredMemoryFact): boolean {
  return (
    fact.polarity === 'affirmed' &&
    !fact.condition &&
    fact.status !== 'proposed' &&
    fact.status !== 'superseded' &&
    fact.status !== 'cancelled'
  );
}

function path(
  hits: readonly StoredMemoryFactHit[],
  score: number,
  links: MemoryEvidenceGroup['links'],
): FactPath {
  const id = hits.map((hit) => hit.fact.factId).join('\u0000');
  return {
    hits,
    score,
    group: {
      groupId: createHash('sha256').update(id).digest('hex').slice(0, 24),
      hops: hits.length as 1 | 2,
      links,
      requiredChunkIds: [...new Set(hits.map((hit) => hit.chunk.chunkId))],
      evidence: hits.map(publicFact),
    },
  };
}

type ScoredFact = { hit: StoredMemoryFactHit; score: number };

/** BM25 over the eligible facts for this query. Only query terms need frequency counters. */
function lexicalFacts(
  facts: readonly StoredMemoryFactHit[],
  query: string,
  minCoverage: number,
): ScoredFact[] {
  const text = normalizeEntityName(query);
  const terms = new Set(tokenizeMemoryText(query));
  const documentFrequency = new Map<string, number>();
  const matches: (ScoredFact & { length: number; frequencies: Map<string, number> })[] = [];
  let totalLength = 0;
  for (const hit of facts) {
    const { fact } = hit;
    let score = 0;
    for (const ref of [fact.subject, fact.object]) {
      if (!ref) continue;
      // The query may write only the nickname or the full name of 「昵称(本名)」, with any spacing.
      const names = [
        ...entityAliases(ref.name),
        ...[...groundedPersonNames(ref.name, fact.quotes)].flatMap(entityAliases),
      ];
      if (names.some((name) => name.length >= 2 && text.includes(name))) score += 3;
      if (ref.identity === 'strong') {
        const identifier = normalizeEntityName(ref.key.split(':').slice(2).join(':'));
        if (identifier && text.includes(identifier)) score += 3;
      }
    }
    const frequencies = new Map<string, number>();
    let length = 0;
    visitMemoryTokens(
      [fact.statement, fact.subject.name, fact.object?.name, fact.value].join(' '),
      (term) => {
        length++;
        if (terms.has(term)) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
      },
    );
    totalLength += length;
    for (const term of frequencies.keys())
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    if (score > 0 || (frequencies.size > 0 && frequencies.size / terms.size >= minCoverage))
      matches.push({ hit, score, length, frequencies });
  }
  const k1 = 1.2;
  const b = 0.75;
  const averageLength = totalLength / Math.max(1, facts.length) || 1;
  for (const match of matches) {
    const norm = k1 * (1 - b + (b * match.length) / averageLength);
    for (const [term, tf] of match.frequencies) {
      const df = documentFrequency.get(term)!;
      const idf = Math.log1p((facts.length - df + 0.5) / (df + 0.5));
      match.score += (idf * (tf * (k1 + 1))) / (tf + norm);
    }
  }
  return matches;
}

/** Expand the union of BM25 and vector candidates before truncating fused paths. */
export function rankFacts(input: {
  query: string;
  analysis: MemoryQueryAnalysis;
  facts: readonly StoredMemoryFactHit[];
  queryVectors?: readonly (readonly number[])[];
  minVectorScore: number;
  minKeywordCoverage: number;
  maxHops: 1 | 2;
}): { paths: FactPath[]; temporal: FactPath[] } {
  const { analysis } = input;
  const facts = input.facts.filter(
    (hit) =>
      !(analysis.current && (hit.fact.status === 'superseded' || hit.fact.status === 'cancelled')),
  );
  const lexical = lexicalFacts(facts, input.query, input.minKeywordCoverage);
  const vector: ScoredFact[] = [];
  for (const hit of facts) {
    const { fact } = hit;
    if (input.queryVectors && fact.vector) {
      const similarity = bestQuerySimilarity(input.queryVectors, fact.vector);
      if (similarity > input.minVectorScore) vector.push({ hit, score: similarity });
    }
  }
  const relevance = new Map<string, number>();
  const weight = (fact: StoredMemoryFact) =>
    (fact.status === 'superseded' || fact.status === 'cancelled') && !analysis.history ? 0.5 : 1;
  // Time-window ranking still considers all eligible facts. Only a channel's
  // own top hits vote for direct paths and contribute expansion origins.
  const origins = new Map<string, ScoredFact>();
  for (const list of [lexical, vector]) {
    list.sort((a, b) => b.score - a.score || a.hit.fact.factId.localeCompare(b.hit.fact.factId));
    list.forEach(({ hit }, index) => {
      const id = hit.fact.factId;
      const vote = reciprocalRank(index);
      if (analysis.timeWindow || input.maxHops === 2)
        relevance.set(id, (relevance.get(id) ?? 0) + vote);
      if (index >= SEEDS_PER_CHANNEL) return;
      origins.set(id, { hit, score: (origins.get(id)?.score ?? 0) + vote });
    });
  }
  const seeds = [...origins.values()];
  const direct = seeds.map(({ hit, score }) => path([hit], score * weight(hit.fact), []));

  const compare = (a: FactPath, b: FactPath) =>
    b.score - a.score || a.group.groupId.localeCompare(b.group.groupId);
  direct.sort(compare);
  // Preserve explicit explanations and links corroborated by direct matches
  // in two different sources. A same-source pair of direct hits adds no evidence.
  function priority(from: StoredMemoryFactHit, to: StoredMemoryFactHit, type: MemoryLinkType) {
    if (type === 'causal') return 0;
    if (!origins.has(to.fact.factId)) return 2;
    return from.memoryId !== to.memoryId ? 1 : 3;
  }
  const paths = new Map<string, FactPath>();
  for (const seed of seeds) {
    if (input.maxHops === 1 || !canContinue(seed.hit.fact)) continue;
    const neighbours: { hit: StoredMemoryFactHit; weight: number; type: MemoryLinkType }[] = [];
    for (const hit of facts) {
      const a = seed.hit.fact,
        b = hit.fact;
      if (b.factId === a.factId) continue;
      const links: { type: MemoryLinkType; weight: number }[] = [];
      const causal = analysis.causal ? 1.5 : 1;
      if (a.causes.includes(b.factId)) links.push({ type: 'causal', weight: 2 * causal });
      else if (b.causes.includes(a.factId)) links.push({ type: 'causal', weight: 1.5 * causal });
      const linked = connected(a, b);
      if (linked) links.push({ type: 'entity', weight: 1 });
      const [ta, tb] = [factWhen(a), factWhen(b)];
      if ((linked || hit.memoryId === seed.hit.memoryId) && ta && tb) {
        const days = distanceDays(ta, tb);
        if (days <= TEMPORAL_LINK_DAYS)
          links.push({
            type: 'temporal',
            weight: (1 - (days / TEMPORAL_LINK_DAYS) * 0.5) * (analysis.timeWindow ? 1.5 : 1),
          });
      }
      // Similarity can nominate either endpoint. Across memories it does not establish a relationship.
      if (hit.memoryId === seed.hit.memoryId && a.vector && b.vector) {
        const similarity = cosine(a.vector, b.vector);
        if (similarity >= SEMANTIC_LINK) links.push({ type: 'semantic', weight: similarity });
      }
      const best = links.sort((x, y) => y.weight - x.weight)[0];
      if (best) {
        const bonus = origins.has(b.factId) ? 0 : (relevance.get(b.factId) ?? 0);
        neighbours.push({ hit, type: best.type, weight: best.weight * weight(b) * (1 + bonus) });
      }
    }
    neighbours.sort(
      (x, y) =>
        priority(seed.hit, x.hit, x.type) - priority(seed.hit, y.hit, y.type) ||
        y.weight - x.weight ||
        x.hit.fact.factId.localeCompare(y.hit.fact.factId),
    );
    for (const neighbour of neighbours.slice(0, NEIGHBORS_PER_SEED)) {
      const { hit, type } = neighbour;
      const from = seed.hit.fact.factId;
      const to = hit.fact.factId;
      // Several origins can lead to the same new fact. Keep its strongest path.
      const key =
        type === 'causal' || origins.has(to)
          ? JSON.stringify([from, to].sort())
          : JSON.stringify([to]);
      const score = seed.score * neighbour.weight;
      if ((paths.get(key)?.score ?? 0) < score)
        paths.set(key, path([seed.hit, hit], score, [{ from, to, type }]));
    }
  }

  const temporal: FactPath[] = [];
  const window = analysis.timeWindow;
  if (window) {
    const inWindow = facts
      .map((hit) => ({ hit, range: factWhen(hit.fact) }))
      .filter(
        ({ hit, range }) =>
          (range && overlaps(range, window)) ||
          (localDate(hit.fact.mentionedAt) !== undefined &&
            contains(window, localDate(hit.fact.mentionedAt)!)),
      )
      .map(({ hit, range }) => ({
        hit,
        relevance: relevance.get(hit.fact.factId) ?? 0,
        distance: range ? distanceDays(range, window) : Number.MAX_SAFE_INTEGER,
      }))
      .sort(
        (a, b) =>
          b.relevance - a.relevance ||
          a.distance - b.distance ||
          (b.hit.fact.mentionedAt ?? '').localeCompare(a.hit.fact.mentionedAt ?? '') ||
          a.hit.fact.factId.localeCompare(b.hit.fact.factId),
      )
      .slice(0, MAX_TEMPORAL);
    for (const entry of inWindow)
      temporal.push(
        path(
          [entry.hit],
          entry.relevance * weight(entry.hit.fact) || 1 / (61 + temporal.length),
          [],
        ),
      );
  }
  // Preserve the leading direct matches. Rank the remaining nominations
  // against complete paths, with redundant associations as a last resort.
  const selected = direct.slice(0, SEEDS_PER_CHANNEL);
  const tier = (p: FactPath) => priority(p.hits[0]!, p.hits[1]!, p.group.links[0]!.type);
  const expanded = [...paths.values()].sort((a, b) => tier(a) - tier(b) || compare(a, b));
  const extra: FactPath[] = [];
  const repeated: FactPath[] = [];
  for (const candidate of expanded) {
    (tier(candidate) === 3 ? repeated : extra).push(candidate);
  }
  const scoreHop = (candidate: FactPath, index: number) => ({
    ...candidate,
    score: HOP_DECAY * reciprocalRank(index),
  });
  const spare = [
    ...direct.slice(SEEDS_PER_CHANNEL),
    ...extra.slice(0, SEEDS_PER_CHANNEL).map(scoreHop),
  ].sort(compare);
  const fallback = repeated
    .slice(0, Math.max(0, SEEDS_PER_CHANNEL - extra.length))
    .map((p, i) => scoreHop(p, extra.length + i));
  return { paths: [...selected, ...spare, ...fallback].slice(0, MAX_PATHS), temporal };
}
