import { ApplicationError, type DataScope } from '@hi-harness/contracts';

/** A scoped keyword (BM25) and vector reader. Storage owns filtering and indexing. */
export interface RetrievalIndex<Filter, Hit, VectorHit> {
  keywordSearch(
    scope: DataScope,
    terms: readonly string[],
    filter: Filter,
    limit: number,
  ): Promise<readonly Hit[]>;
  /** Visit each segment or return an array. Reject overflow in either mode. */
  vectorCandidates(
    scope: DataScope,
    profile: string,
    filter: Filter,
    limit: number,
    visit?: (hit: VectorHit) => void,
  ): Promise<readonly VectorHit[]>;
}

/** Zero-based rank. Memory chooses the weights and which channels may stack. */
export function reciprocalRank(index: number, weight = 1) {
  return weight / (10 + index + 1);
}
export interface SourceSpan {
  start: number;
  end: number;
  contextText?: string;
}
/** Versioned, deterministic Chinese bigrams plus intact and component identifiers. */
export function tokenize(text: string): string[] {
  const terms = new Set<string>();
  for (const match of text
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(/[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu)) {
    const word = match[0];
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) terms.add(word);
      for (let i = 0; i + 1 < chars.length; i++) terms.add(chars[i]! + chars[i + 1]!);
    } else {
      terms.add(word);
      for (const part of word.split('_')) if (part) terms.add(part);
    }
  }
  // Keep versions, dates and codes whole as well (1.8, 2026-11-10, nx-71n, dataset:206):
  // their parts alone cannot tell 1.8 from 1.9 or the 15th from the 16th.
  for (const match of text
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(
      /(?:(?!\p{Script=Han})[\p{L}\p{N}_])+(?:[.:/-](?:(?!\p{Script=Han})[\p{L}\p{N}_])+)+/gu,
    ))
    if (match[0].length <= 128) terms.add(match[0]);
  return [...terms];
}

export function windows(
  content: string,
  range: SourceSpan,
  maxChars: number,
  overlapChars: number,
  structural: boolean,
): SourceSpan[] {
  if (
    !Number.isSafeInteger(maxChars) ||
    maxChars < 1 ||
    !Number.isSafeInteger(overlapChars) ||
    overlapChars < 0 ||
    overlapChars >= maxChars
  )
    throw new RangeError('invalid_retrieval_window');
  const offsets = [range.start];
  for (const point of content.slice(range.start, range.end))
    offsets.push(offsets.at(-1)! + point.length);
  const result: SourceSpan[] = [];
  let index = 0;
  while (index < offsets.length - 1) {
    let endIndex = Math.min(index + maxChars, offsets.length - 1);
    if (structural && endIndex < offsets.length - 1) {
      for (let candidate = endIndex; candidate > index + Math.floor(maxChars / 2); candidate--) {
        if (/[\n。！？.!?]/u.test(content.slice(offsets[candidate - 1]!, offsets[candidate]!))) {
          endIndex = candidate;
          break;
        }
      }
    }
    result.push({ ...range, start: offsets[index]!, end: offsets[endIndex]! });
    if (result.length > 512) throw new ApplicationError('too_large', 'memory_chunk_limit');
    if (endIndex === offsets.length - 1) break;
    index = Math.max(index + 1, endIndex - overlapChars);
  }
  return result;
}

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
