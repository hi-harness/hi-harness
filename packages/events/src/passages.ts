import type { EventRecord, EventSearchQuery, RequestContext } from '@hi-harness/contracts';
import { rankPassages, sourceRevision, windows, type PassageEncoder } from '@hi-harness/retrieval';
import type { EventService } from './api.js';
import { canFollow, origin, relation } from './event-changes.js';

export type { PassageEncoder };
export const eventRevision = (record: EventRecord) => sourceRevision(record.received.event);
const defaultLimit = 3;
const changeBudget = defaultLimit * 256;
type Field = 'body' | 'context';
type Locator = { eventId: string; revision: string };
type Range = {
  start: number;
  end: number;
  firstStart?: number;
  occurrences?: number;
  starts?: number[];
};
type Passage = Locator & Range & { field: Field; timestamp: string; relation?: string };
type Request = {
  query: string;
  field?: Field | undefined;
  refs?: readonly Locator[] | undefined;
  since?: Locator | undefined;
};
type Reader = Pick<EventService, 'get' | 'search'>;

function fieldText(record: EventRecord, field: Field) {
  const value = record.received.event[field];
  return typeof value === 'string' ? value : JSON.stringify(value);
}

async function pinned(events: Reader, context: RequestContext, ref: Locator) {
  const record = await events.get(context, ref.eventId);
  return record?.eventId === ref.eventId && eventRevision(record) === ref.revision
    ? record
    : undefined;
}

// Reuse a vector for exact repetitions, while retaining the latest location
// and a bounded list of offsets for reconstructing changes of mind.
function passageRanges(text: string, end: number, limit: number): Range[] {
  const distinct = new Map<string, Range>();
  for (const match of text.slice(0, end).matchAll(/[^。！？\r\n]+[。！？]?/gu)) {
    const value = match[0];
    if (!value.trim()) continue;
    const prior = distinct.get(value);
    if (prior) {
      prior.firstStart ??= prior.start;
      prior.occurrences = (prior.occurrences ?? 1) + 1;
      prior.starts ??= [prior.start];
      if (prior.starts.length === 8) prior.starts.shift();
      prior.starts.push(match.index);
      prior.start = match.index;
      prior.end = match.index + value.length;
      continue;
    }
    if (value.length > 256 || distinct.size >= limit)
      return windows(text, { start: 0, end }, 256, 32, true);
    distinct.set(value, { start: match.index, end: match.index + value.length });
  }
  return [...distinct.values()].sort((a, b) => a.start - b.start);
}

// Satisfy small requests first. Split the remaining budget evenly across
// large messages, independently for UTF-16 input and encoder batches.
function allocate(lengths: number[], budget: number) {
  const slots: number[] = [];
  const sorted = lengths.map((length, i) => ({ length, i })).sort((a, b) => a.length - b.length);
  for (const [pos, { length, i }] of sorted.entries()) {
    const share = Math.min(length, Math.floor(budget / (sorted.length - pos)));
    slots[i] = share;
    budget -= share;
  }
  return slots;
}

function candidates(records: EventRecord[], field: Field, links: Map<string, string>) {
  const bodies = records.map((r) => fieldText(r, field) ?? '');
  const units = allocate(
    bodies.map((t) => t.length),
    48000,
  );
  const docs = bodies.map((text, i) => {
    let end = units[i]!;
    if (end < text.length && text.codePointAt(end - 1)! > 0xffff) end--;
    // Preserve the full sequence of a short reply, including any retraction.
    const whole = links.size && end > 0 && end <= 256;
    return { text, end, ranges: whole ? [{ start: 0, end }] : passageRanges(text, end, 96) };
  });
  const initial = allocate(
    docs.map((d) => d.ranges.length),
    96,
  );
  for (const [i, d] of docs.entries()) {
    if (d.ranges.length > initial[i]!) d.ranges = passageRanges(d.text, d.end, initial[i]!);
  }
  const slots = allocate(
    docs.map((d) => d.ranges.length),
    96,
  );
  const texts: string[] = [],
    spans: Passage[] = [];
  const truncated: (Locator & { field: Field; offset: number })[] = [];
  for (const [i, record] of records.entries()) {
    const { text, end, ranges } = docs[i]!;
    const locator = { eventId: record.eventId, revision: eventRevision(record), field };
    const rest = ranges[slots[i]!];
    if (rest || end < text.length) truncated.push({ ...locator, offset: rest?.start ?? end });
    const link = links.get(record.eventId);
    const source = origin(record)?.display;
    for (const span of ranges.slice(0, slots[i])) {
      spans.push({
        ...locator,
        ...source,
        ...(link && { relation: link }),
        timestamp: record.received.event.timestamp,
        ...span,
      });
      texts.push(text.slice(span.start, span.end));
    }
  }
  return {
    texts,
    spans,
    truncated,
    wholePage: links.size > 0 && bodies.every((t) => t.length > 0 && t.length <= 256),
  };
}

// Within each group, keep both a relevant quote and a recent change.
// Map insertion order follows the storage page (newest event first).
function changesFirst(spans: Passage[], ranked: number[], semanticOnly: ReadonlySet<number>) {
  const latest = new Map<string, number>();
  spans.forEach((s, i) => latest.set(s.eventId, i));
  const best = new Map<string, number>();
  for (const i of ranked) {
    const id = spans[i]!.eventId;
    if (!best.has(id)) best.set(id, i);
  }
  const first = new Set<number>();
  for (const unverified of [false, true]) {
    const inGroup = (i: number) => (spans[i]!.relation === 'unverified') === unverified;
    const recent = [...latest.values()]
      .filter(inGroup)
      .map((i) => best.get(spans[i]!.eventId) ?? i);
    const matches = [...best.values()].filter(inGroup);
    // Prefer a new linked reply even when it just says "wait". For an
    // unlinked chat, prefer a match over unrelated recent conversation.
    const priority = unverified ? [matches[0], recent[0]] : [recent[0], matches[0]];
    for (const i of priority) if (i !== undefined) first.add(i);
    // Reserve a route for a paraphrased update when several messages
    // repeat the original keywords. Never award two first slots to one event.
    if (matches.filter((i) => !semanticOnly.has(i)).length >= 2) {
      const paraphrase = matches.find((i) => semanticOnly.has(i));
      if (paraphrase !== undefined) first.add(paraphrase);
    }
    for (const i of [...matches, ...recent]) first.add(i);
  }
  // Charge only the chosen quote, not the entire message it came from.
  // A long unrelated body must not reset the whole page to three results.
  let remaining = changeBudget,
    count = 0;
  for (const i of first) {
    remaining -= spans[i]!.end - spans[i]!.start;
    if (remaining < 0) break;
    count++;
  }
  return {
    order: [...new Set([...first, ...latest.values(), ...ranked])],
    limit: Math.max(defaultLimit, count),
  };
}

export async function searchPassages(
  events: Reader,
  context: RequestContext,
  request: Request,
  filters: Omit<EventSearchQuery, 'query'>,
  encoder?: PassageEncoder,
) {
  const reasons = new Set<string>();
  const field = request.field ?? 'body';
  const records: EventRecord[] = [];
  const links = new Map<string, string>();
  let nextCursor: string | undefined;
  const { since, refs } = request;
  if (since) {
    const anchor = await pinned(events, context, since);
    const base = anchor && origin(anchor);
    if (!anchor) reasons.add('unavailable_or_changed');
    else if (!base || !canFollow(base)) reasons.add('source_unavailable');
    else {
      const from = anchor.received.event.timestamp;
      const page = await events.search(context, {
        source: base.source,
        from,
        cursor: filters.cursor,
        limit: 8,
      });
      nextCursor = page.nextCursor;
      for (const record of page.items) {
        if (record.eventId === since.eventId) continue;
        const source = origin(record);
        if (!source) {
          reasons.add('source_unavailable');
          continue;
        }
        const link = relation(base, source);
        const delta = Date.parse(record.received.event.timestamp) - Date.parse(from);
        if (!link || delta < 0) continue;
        if (!delta) reasons.add('ambiguous_time');
        if (!delta || link === 'unverified') reasons.add('unverified_relation');
        links.set(record.eventId, delta ? link : 'unverified');
        records.push(record);
      }
    }
  } else if (refs) {
    for (const ref of refs) {
      const record = await pinned(events, context, ref);
      if (!record) reasons.add('unavailable_or_changed');
      else records.push(record);
    }
  } else {
    const page = await events.search(context, { ...filters, limit: 8 });
    for (const record of page.items) {
      if (
        filters.source?.conversationId &&
        origin(record)?.source.conversationId !== filters.source.conversationId
      )
        reasons.add('source_unavailable');
      else records.push(record);
    }
    nextCursor = page.nextCursor;
  }
  if (nextCursor) reasons.add('more_events');
  if (since) {
    const times = new Set<number>();
    for (const record of records) {
      const time = Date.parse(record.received.event.timestamp);
      if (times.has(time)) reasons.add('ambiguous_time');
      times.add(time);
    }
  }
  const { texts, spans, truncated, wholePage } = candidates(records, field, links);
  if (truncated.length) reasons.add('budget');
  // Only skip ranking when every change fits. An explicit limit can
  // require selection even for a page containing only short messages.
  const allFit =
    wholePage &&
    texts.length <= (filters.limit ?? 8) &&
    texts.reduce((sum, t) => sum + t.length, 0) <= changeBudget;
  const {
    semantic,
    order: ranked,
    semanticOnly,
  } = allFit
    ? { semantic: 'not_needed', order: [], semanticOnly: new Set<number>() }
    : await rankPassages(context, request.query, texts, encoder);
  if (!allFit && semantic !== 'available' && texts.length) reasons.add('semantic_' + semantic);
  const selection = since
    ? changesFirst(spans, ranked, semanticOnly)
    : { order: ranked, limit: defaultLimit };
  const limit = filters.limit ?? selection.limit;
  const items = [];
  const verified = new Map<string, string | undefined>();
  for (const i of selection.order) {
    if (items.length === limit) {
      reasons.add('more_matches');
      break;
    }
    const span = spans[i]!;
    if (!verified.has(span.eventId)) {
      const current = await pinned(events, context, span);
      verified.set(span.eventId, current ? fieldText(current, field) : undefined);
    }
    const text = verified.get(span.eventId)?.slice(span.start, span.end);
    if (text === undefined || text !== texts[i]) {
      reasons.add('unavailable_or_changed');
      continue;
    }
    if (since && (span.start !== 0 || span.end !== verified.get(span.eventId)?.length))
      reasons.add('excerpt_only');
    if (span.occurrences && span.occurrences > 8) reasons.add('more_occurrences');
    items.push({ ...span, text });
  }
  for (const t of truncated) {
    if (!verified.has(t.eventId)) {
      const current = await pinned(events, context, t);
      verified.set(t.eventId, current ? fieldText(current, field) : undefined);
    }
    if (!verified.get(t.eventId)) reasons.add('unavailable_or_changed');
  }
  if (since && (links.size || nextCursor) && !(await pinned(events, context, since))) {
    reasons.add('unavailable_or_changed');
    items.length = 0;
    truncated.length = 0;
    nextCursor = undefined;
  }
  return {
    items,
    coverage: {
      scanned: records.length,
      semantic,
      collection: 'unknown',
      partial: reasons.size > 0,
      reasons: [...reasons],
      ...(truncated.length && { truncated: truncated.filter((t) => verified.get(t.eventId)) }),
    },
    ...(nextCursor && { nextCursor }),
  };
}
