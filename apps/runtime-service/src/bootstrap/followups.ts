import { createIdeaGuidance } from '@hh/goals';
import { createFollowupToolService } from '@hh/tools';
export function createRuntimeFollowups(ports: Parameters<typeof createIdeaGuidance>[0]) {
  const guidance = createIdeaGuidance(ports);
  return {
    bindings: guidance.bindings,
    promptDrafts: guidance.promptDrafts,
    tools: createFollowupToolService(guidance),
  };
}
