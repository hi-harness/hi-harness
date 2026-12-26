import { z } from 'zod';
import type { RequestContext } from '@hi-harness/contracts';
import { createPromptService } from '@hi-harness/prompts';
import {
  candidateSchema,
  type MemoryCandidate,
  type MemoryDocument,
  type MemoryModel,
  type MemoryRequest,
  type MemorySource,
} from './generation-api.js';
import { operationEvidence } from './generation-operations.js';
import { forgetSubject } from './generation-forget.js';
import { estimateMemoryInputTokens, memoryInputBudget } from './generation-request.js';

const line = z
  .string()
  .trim()
  .min(1)
  .max(360)
  .regex(/^[^\r\n\0]+$/u);
const responseSchema = z.strictObject({
  facts: z
    .array(
      z.strictObject({
        fact: line,
        sourceId: z.string().min(1),
        quote: z.string().trim().min(1).max(480),
        support: z.string().trim().min(1).max(600),
      }),
    )
    .max(8),
});
const decisionSchema = z.strictObject({ keep: z.array(z.boolean()).max(8) });
function direct(s: MemorySource) {
  return s.origin === 'session' && s.role === 'user' && s.preferenceEligible === true;
}
function grounded(d: MemoryCandidate, sources: readonly MemorySource[]) {
  return (
    d.type === 'user' &&
    d.applicability === 'user' &&
    d.certainty !== 'inferred' &&
    d.evidence.length > 0 &&
    sources.every((s) => direct(s) && !forgetSubject(s)) &&
    d.evidence.every((e) =>
      sources.some((s) => s.sourceId === e.sourceId && s.text.includes(e.quote)),
    )
  );
}
function summary({ content, evidence }: MemoryCandidate) {
  return { content, evidence: evidence.map(({ sourceId, quote }) => ({ sourceId, quote })) };
}
function excerpt(text: string, limit: number) {
  return text.length <= limit
    ? text
    : text
        .slice(0, limit - 1)
        .replace(/[\uD800-\uDBFF]$/u, '')
        .trimEnd() + '…';
}

/** The organizer owns the incoming document. Only narrow an otherwise deleted note. */
export async function reviewConflictPreferences(
  model: MemoryModel,
  context: RequestContext,
  { now, timezone }: MemoryRequest['environment'],
  previous: MemoryDocument,
  addition: MemoryDocument,
  batch: readonly MemorySource[],
  background: readonly MemorySource[],
  visible: Iterable<MemoryDocument>,
  onReview: () => void,
  signal?: AbortSignal,
) {
  if (
    previous.origin !== 'memory-compress' ||
    previous.checkScope ||
    previous.automaticPreference ||
    previous.validFrom ||
    previous.validTo ||
    previous.uncertainty ||
    addition.checkScope ||
    addition.automaticPreference ||
    !grounded(previous, previous.sources) ||
    !grounded(addition, addition.sources)
  )
    return;
  const since = Math.min(...previous.sources.map((s) => Date.parse(s.sourceTime)));
  if (!Number.isFinite(since)) return;
  // Background can veto a proposal. Only the old note can supply evidence.
  const veto = new Set<string>();
  for (const source of background) {
    if (
      source.origin !== 'session' ||
      source.role !== 'user' ||
      Date.parse(source.sourceTime) <= since
    )
      continue;
    if (forgetSubject(source)) return;
    veto.add(source.text);
  }
  for (const doc of visible) {
    if (
      doc.memoryId === previous.memoryId ||
      (doc.batchId === previous.batchId && !doc.updatedAt) ||
      doc.batchId === addition.batchId
    )
      continue;
    for (const { sourceId, quote } of operationEvidence(doc)) {
      const source = doc.sources.find((s) => s.sourceId === sourceId);
      if (source && direct(source) && Date.parse(source.sourceTime) > since) veto.add(quote);
    }
  }
  const input = {
    ...(veto.size ? { backgroundForVetoOnly: [...veto], backgroundMaySupportFacts: false } : {}),
    previous: summary(previous),
    proposed: summary(addition),
    currentStatements: batch.filter(direct).map((s) => s.text),
  };
  // Never truncate an instruction that could veto retention.
  if (JSON.stringify(input).length > 24000) return;
  const prompts = createPromptService();
  const guidance = veto.size
    ? (await prompts.render({ id: 'memory.preference-veto', version: '1.0.0', variables: {} })).text
    : undefined;
  async function ask(proposal?: z.infer<typeof responseSchema>) {
    const instructions = await prompts.render({
      id: proposal ? 'memory.verify-preferences' : 'memory.conflict-preferences',
      version: '1.0.0',
      variables: {},
    });
    const request: MemoryRequest = {
      systemPrompt: guidance ? instructions.text + '\n\n' + guidance : instructions.text,
      environment: { now, timezone, user: '', goals: [] },
      events: [],
      sessions: [],
      outputSchema: z.toJSONSchema(proposal ? decisionSchema : responseSchema),
      factUpdate: structuredClone(proposal ? { ...input, proposal } : input),
    };
    if (
      estimateMemoryInputTokens(request) + (model.inputTokenReserve ?? 0) >
      memoryInputBudget(model.contextWindow)
    )
      throw new Error('memory_review_over_budget');
    signal?.throwIfAborted();
    if (!proposal) onReview();
    const result = await model.generate(context, request, signal ? { signal } : undefined);
    signal?.throwIfAborted();
    return result.output;
  }
  const { facts } = responseSchema.parse(await ask());
  const seen = new Set<string>();
  const eligible = facts.filter(({ fact, sourceId, quote, support }) => {
    if (
      (previous.evidence.length === 1 && previous.evidence[0]!.quote.trim() === quote) ||
      previous.content.trim() === fact ||
      seen.has(fact) ||
      addition.content.includes(fact) ||
      !previous.content.includes(support) ||
      !previous.evidence.some((e) => e.sourceId === sourceId && e.quote.includes(quote))
    )
      return false;
    seen.add(fact);
    return true;
  });
  if (!eligible.length) return;
  const { keep } = decisionSchema.parse(await ask({ facts: eligible }));
  if (keep.length !== eligible.length) return;
  const kept = eligible.filter((_, i) => keep[i]);
  if (!kept.length) return;
  const content = kept.map((f) => f.fact).join(' ');
  if (content.length > 1200 || !candidateSchema.shape.content.safeParse(content).success) return;
  const document: MemoryDocument = {
    ...previous,
    title: excerpt(content, 20),
    description: excerpt(content, 150),
    content,
    updatedAt: addition.createdAt,
    sources: previous.sources.filter((s) => kept.some((f) => f.sourceId === s.sourceId)),
    evidence: kept.map(({ sourceId, quote }) => ({ sourceId, quote })),
    changes: [
      ...(previous.changes ?? []).slice(-4),
      {
        at: addition.createdAt,
        previousTitle: previous.title,
        previousContent: previous.content.slice(0, 1200),
      },
    ],
  };
  delete document.profileReason;
  delete document.importance;
  delete document.review;
  return document;
}
