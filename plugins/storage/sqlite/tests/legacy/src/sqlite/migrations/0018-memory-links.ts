/**
 * Decisions from Memory maintenance, per graph profile. An entity pair is the same or different
 * (a decision is kept either way so the model is not asked again); deleting a row undoes it.
 * A fact pair records whether the earlier fact caused the later one across sources.
 */
export const memoryLinksMigration = {
  version: 18,
  name: 'memory-links',
  sql: `
    CREATE TABLE memory_entity_links (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, profile TEXT NOT NULL,
      left_key TEXT NOT NULL, right_key TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('same','different')),
      decided_at TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,profile,left_key,right_key),
      CHECK(left_key < right_key)
    );
    CREATE TABLE memory_fact_links (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, profile TEXT NOT NULL,
      effect_fact TEXT NOT NULL, cause_fact TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('causal','not_causal')),
      decided_at TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,profile,effect_fact,cause_fact)
    );
  `,
} as const;
