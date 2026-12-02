export const now = '2026-11-20T10:00:00+08:00';
export const emptyMemoryBatch = { memories: [], conflicts: [], promote: [], supersede: [] };

export function userEvidence(id, text, patch = {}) {
  return {
    sourceId: 'message:' + id,
    conversationId: 'main',
    sourceTime: now,
    receivedAt: now,
    timezone: 'Asia/Shanghai',
    text,
    role: 'user',
    origin: 'session',
    preferenceEligible: true,
    ...patch,
  };
}

export function memoryInput(sources) {
  const byConversation = new Map();
  for (const source of sources) {
    const messages = byConversation.get(source.conversationId) ?? [];
    messages.push(source);
    byConversation.set(source.conversationId, messages);
  }
  return {
    environment: { now, timezone: 'Asia/Shanghai', user: 'synthetic', goals: [] },
    events: [],
    sessions: [...byConversation].map(([conversationId, messages]) => ({
      conversationId,
      messages,
    })),
  };
}

export function candidate(sources, content, certainty = 'reported') {
  return {
    key: 'preference',
    type: 'user',
    title: '长期偏好',
    content,
    certainty,
    applicability: 'user',
    preferenceScope: 'general',
    originalTime: null,
    occurredAt: null,
    validFrom: null,
    validTo: null,
    uncertainty: null,
    evidence: sources.map(({ sourceId, text }) => ({ sourceId, quote: text })),
  };
}

export function adjudication(preference, patch = {}) {
  return {
    output: {
      decision: 'keep',
      importance: null,
      previousId: null,
      conflictMemoryIds: [],
      reason: 'deterministic confidence fixture',
      profileEvidence: null,
      mergedExperience: null,
      preference,
      ...patch,
    },
  };
}

export function explicit(source, scope = 'general', label = null, quote = source.text) {
  return {
    confidence: 'high',
    scope,
    label,
    quote,
    sourceIds: [source.sourceId],
    counterEvidence: null,
  };
}
