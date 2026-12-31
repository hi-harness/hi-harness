import { createHash } from 'node:crypto';
import { dataScopeKey, type RequestContext } from '@hi-harness/contracts';

// Hash the original structure, never the flattened Memory text. A body and its
// preceding context can otherwise look identical to a single, longer body.
export function sourceRevision(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// One cache per local model. Keys include the exact input after prefixing and
// token splitting. No text, event IDs or hits survive in the cache.
export function createVectorCache() {
  const vectors = new Map<string, Promise<number[]>>();
  return {
    clear() {
      vectors.clear();
    },
    async read(
      context: RequestContext,
      texts: readonly string[],
      infer: (texts: readonly string[]) => Promise<number[][]>,
    ) {
      const scope = [dataScopeKey(context.scope), context.principalId];
      const keys = texts.map((text) => sourceRevision([...scope, text]));
      const missing = new Map<string, string>();
      for (const [i, key] of keys.entries()) if (!vectors.has(key)) missing.set(key, texts[i]!);
      if (missing.size) {
        const batch = Promise.resolve().then(() => infer([...missing.values()]));
        let i = 0;
        for (const key of missing.keys()) {
          const index = i++;
          const vector = batch.then((values) => {
            if (values.length !== missing.size || !values[index])
              throw new Error('invalid_embedding_count');
            return values[index];
          });
          vectors.set(key, vector);
          void vector.catch(() => {
            if (vectors.get(key) === vector) vectors.delete(key);
          });
        }
      }
      // Collect the promises before eviction, including in batches larger than the cache.
      const pending = keys.map((key) => vectors.get(key)!);
      while (vectors.size > 256) vectors.delete(vectors.keys().next().value!);
      return (await Promise.all(pending)).map((v) => v.slice());
    },
  };
}
