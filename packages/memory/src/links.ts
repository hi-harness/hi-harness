import type { StoredMemoryFactHit, StoredMemoryLinks } from './memory-api.js';

const fullPersonName =
  /(?:^|[^\p{L}\p{N}_.@/-])(\p{Script=Han}{2,6})\s*\(\s*(\p{Script=Han}{2,4})\s*\)/gu;
const roleNames = new Set(['用户', '同事', '助手', '员工', '实习', '实习生', '负责人', '管理员']);
const quotedResourceUrl = /https?:\/\/[^\s<>()\[\]{}"'“”‘’，。、；！？]+/gi;

function resourceUrl(value: string) {
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.username || url.password ? undefined : url.href;
}

/** Comparable form of an entity name: case, width and spacing do not distinguish names. */
export const normalizeEntityName = (name: string) =>
  name.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

export function groundedPersonNames(name: string, quotes: readonly { text: string }[]) {
  const normalized = normalizeEntityName(name);
  const names = new Set<string>();
  for (const { text } of quotes)
    for (const [, nick, full] of text.normalize('NFKC').matchAll(fullPersonName)) {
      if (nick === full || roleNames.has(nick!) || roleNames.has(full!)) continue;
      const pair = `${nick}(${full})`;
      if (normalized === nick || normalized === full || normalized === pair) names.add(pair);
    }
  return names;
}

/**
 * The normalized name and, for display names written 「昵称(本名)」, each part on its own, so a
 * later 「里瑟」 can be matched to an earlier 「里瑟(冯文超)」. Parts shorter than two characters are
 * too ambiguous to match on.
 */
export function entityAliases(name: string): string[] {
  const text = normalizeEntityName(name);
  const parts = /^(.+?)\((.+)\)$/.exec(text);
  return parts ? [text, ...[parts[1]!, parts[2]!].filter((part) => part.length >= 2)] : [text];
}

/**
 * Apply maintenance decisions before any graph use: entities judged the same share one canonical
 * key (a strong identity wins, otherwise the smallest key, so the result is stable), and confirmed
 * cross-source causes join the effect's causes. Facts themselves are never rewritten in storage.
 */
export function canonicalKeys(links: StoredMemoryLinks): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  const rank = (key: string) => (key.startsWith('strong:') ? 0 : 1);
  for (const { leftKey, rightKey, verdict } of links.entities) {
    if (verdict !== 'same') continue;
    const a = find(leftKey),
      b = find(rightKey);
    if (a === b) continue;
    const [keep, drop] = rank(a) < rank(b) || (rank(a) === rank(b) && a < b) ? [a, b] : [b, a];
    parent.set(keep, keep);
    parent.set(drop, keep);
  }
  return new Map([...parent.keys()].map((key) => [key, find(key)]));
}

export function applyMemoryLinks(
  hits: readonly StoredMemoryFactHit[],
  links: StoredMemoryLinks,
): StoredMemoryFactHit[] {
  const canonical = canonicalKeys(links);
  const causes = new Map<string, string[]>();
  for (const link of links.facts)
    if (link.verdict === 'causal')
      causes.set(link.effectFact, [...(causes.get(link.effectFact) ?? []), link.causeFact]);
  if (!canonical.size && !causes.size) return [...hits];
  const present = new Set(hits.map((hit) => hit.fact.factId));
  return hits.map((hit) => {
    const { fact } = hit;
    const subject = canonical.get(fact.subject.key);
    const object = fact.object && canonical.get(fact.object.key);
    const extra = (causes.get(fact.factId) ?? []).filter((id) => present.has(id));
    if (!subject && !object && !extra.length) return hit;
    return {
      ...hit,
      fact: {
        ...fact,
        subject: subject ? { ...fact.subject, key: subject } : fact.subject,
        ...(fact.object ? { object: object ? { ...fact.object, key: object } : fact.object } : {}),
        causes: [...new Set([...fact.causes, ...extra])],
      },
    };
  });
}

/**
 * On graph reads, connect people by a shared nickname/full-name annotation in their own
 * evidence, and resources by an exact URL grounded in each source. Distinct IDs and reviewed
 * differences remain separate. Facts and review decisions are unchanged.
 */
export function applyGroundedGraphLinks(
  hits: readonly StoredMemoryFactHit[],
  links: StoredMemoryLinks,
): StoredMemoryFactHit[] {
  const linked = applyMemoryLinks(hits, links);
  const canonical = canonicalKeys(links);
  const groups = new Map<string, Set<string>>();
  const claims = new Map<string, Set<string>>();
  const distinct = new Map<string, Set<string>>();
  function separate(a: string, b: string) {
    if (a === b) return;
    const [left, right] = a < b ? [a, b] : [b, a];
    const others = distinct.get(left) ?? new Set<string>();
    others.add(right);
    distinct.set(left, others);
  }
  for (const { leftKey, rightKey, verdict } of links.entities)
    if (verdict === 'different')
      separate(canonical.get(leftKey) ?? leftKey, canonical.get(rightKey) ?? rightKey);

  function claim(key: string, identity: string) {
    const keys = groups.get(identity) ?? new Set<string>();
    keys.add(key);
    groups.set(identity, keys);
    const identities = claims.get(key) ?? new Set<string>();
    identities.add(identity);
    claims.set(key, identities);
  }

  for (const { fact } of linked) {
    const refs = [fact.subject, ...(fact.object ? [fact.object] : [])];
    if (fact.object) separate(fact.subject.key, fact.object.key);
    for (const ref of refs)
      if (ref.type === 'ACTOR' && ref.subtype === 'person')
        for (const name of groundedPersonNames(ref.name, fact.quotes))
          claim(ref.key, 'person:' + name);
    const resources = refs.flatMap((ref) => {
      const url = ref.type === 'RESOURCE' ? resourceUrl(ref.name.trim()) : undefined;
      return url ? [{ key: ref.key, subtype: ref.subtype, url }] : [];
    });
    if (resources.length)
      for (const { text } of fact.quotes) {
        const urls = new Set((text.match(quotedResourceUrl) ?? []).map(resourceUrl));
        for (const { key, subtype, url } of resources)
          if (urls.has(url)) claim(key, `resource:${subtype}:${url}`);
      }
  }
  const inferred: StoredMemoryLinks['entities'][number][] = [];
  for (const group of groups.values()) {
    const keys = [...group].filter((key) => claims.get(key)!.size === 1).sort();
    if (keys.length < 2 || keys.filter((key) => key.startsWith('strong:')).length > 1) continue;
    const members = new Set(keys);
    if (keys.some((key) => [...(distinct.get(key) ?? [])].some((other) => members.has(other))))
      continue;
    for (const key of keys.slice(1))
      inferred.push({ leftKey: keys[0]!, rightKey: key, verdict: 'same' });
  }
  return inferred.length ? applyMemoryLinks(linked, { entities: inferred, facts: [] }) : linked;
}
