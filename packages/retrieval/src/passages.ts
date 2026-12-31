import type { RequestContext } from '@hi-harness/contracts';
import { cosine, reciprocalRank, tokenize } from './primitives.js';

export interface PassageEncoder {
  embedQuery(query: string, context: RequestContext): Promise<readonly number[]>;
  embedPassages(
    texts: readonly string[],
    context: RequestContext,
  ): Promise<readonly (readonly number[])[]>;
}

// Memory keeps SQLite FTS5. For a bounded, authorized set of transient
// passages use binary term frequency, matching the tokenizer's distinct terms.
function bm25(query: string, texts: readonly string[]) {
  const terms = new Set(tokenize(query));
  const docs = texts.map(tokenize);
  const df = new Map<string, number>();
  for (const doc of docs) for (const t of doc) if (terms.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  const avg = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  return docs.map((doc) => {
    let score = 0;
    for (const term of doc) {
      const n = df.get(term);
      if (n) score += Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
    }
    return (score * 2.2) / (1 + 1.2 * (0.25 + (0.75 * doc.length) / avg));
  });
}

// A timed out native call cannot be cancelled. Avoid piling up new calls
// on that provider until it settles.
// Several callers can reach the deadline before the first one settles.
const stalled = new WeakMap<PassageEncoder, number>();
export async function rankPassages(
  context: RequestContext,
  query: string,
  texts: readonly string[],
  encoder?: PassageEncoder,
) {
  const scores = new Map<number, number>();
  const fuse = (values: number[], weight: number, floor: number) => {
    values
      .map((score, index) => ({ score, index }))
      .filter((x) => x.score > floor)
      .sort((a, b) => b.score - a.score)
      .forEach(({ index }, rank) =>
        scores.set(index, (scores.get(index) ?? 0) + reciprocalRank(rank, weight)),
      );
  };
  const lexical = bm25(query, texts);
  fuse(lexical, 1, 0);
  let semantic: 'disabled' | 'available' | 'failed' | 'timeout' = 'disabled';
  if (encoder && texts.length && stalled.has(encoder)) semantic = 'timeout';
  else if (encoder && texts.length) {
    // The optional encoder can outlive the request. Never mutate the scores
    // after timeout, or start a second batch for a late query embedding.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        stalled.set(encoder, (stalled.get(encoder) ?? 0) + 1);
        resolve(undefined);
      }, 1500);
    });
    try {
      const compute = async () => {
        const q = await encoder.embedQuery(query, context);
        if (expired) return;
        const vectors = await encoder.embedPassages(texts, context);
        if (expired) return;
        if (vectors.length !== texts.length) throw new Error('invalid_embedding_count');
        return vectors.map((v) => cosine(q, v));
      };
      const similarities = await Promise.race([
        compute().finally(() => {
          if (!expired) return;
          const remaining = stalled.get(encoder)! - 1;
          if (remaining) stalled.set(encoder, remaining);
          else stalled.delete(encoder);
        }),
        deadline,
      ]);
      if (similarities) {
        fuse(similarities, 0.75, 0.25);
        semantic = 'available';
      } else semantic = 'timeout';
    } catch {
      semantic = 'failed';
    } finally {
      clearTimeout(timer);
    }
  }
  const order = [...scores].sort((a, b) => b[1] - a[1]).map(([index]) => index);
  // A paraphrase may have no terms in common with the original question.
  return { semantic, order, semanticOnly: new Set(order.filter((i) => lexical[i] === 0)) };
}
