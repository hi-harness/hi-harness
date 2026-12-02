import { readPackageText } from '@hh/fs';
import type { PromptDescriptor, PromptService } from './api.js';
import { promptManifest } from './manifest.js';

export function createPromptService(
  manifest: readonly PromptDescriptor[] = promptManifest,
  root: URL = new URL('./', import.meta.url),
): PromptService {
  return {
    async render(input) {
      const descriptor = manifest.find(
        (item) => item.id === input.id && item.version === input.version,
      );
      if (!descriptor) throw new Error('Unknown prompt version: ' + input.id + '@' + input.version);
      for (const variable of descriptor.variables)
        if (typeof input.variables[variable] !== 'string')
          throw new Error('Missing prompt variable: ' + variable);
      const template = await readPackageText(new URL(descriptor.templatePath, root));
      const text = template.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_match, name: string) => {
        const value = input.variables[name];
        if (value === undefined) throw new Error('Unknown prompt variable: ' + name);
        return value;
      });
      return { id: input.id, version: input.version, text };
    },
  };
}

interface ChoiceQuestion {
  id: string;
  instructions: string;
}

/** Attach each product question's criteria before a native provider encodes it on the wire. */
export async function renderDecisionChoices(
  routing: readonly ChoiceQuestion[],
  memory: readonly ChoiceQuestion[] = [],
  memoryCriteria?: Record<'record' | 'trash', string>,
) {
  const prompts = createPromptService();
  async function renderGroup(questions: readonly ChoiceQuestion[], memoryOnly: boolean) {
    if (!questions.length) return [];
    if (memoryOnly && memoryCriteria)
      return questions.map(({ id, instructions }) => ({
        id,
        instructions,
        criteria: memoryCriteria,
      }));
    const prompt = await prompts.render({
      id: 'decision.criteria',
      version: memoryOnly ? '1.3.0' : '1.0.0',
      variables: {},
    });
    const criteria: Record<string, string> = JSON.parse(prompt.text);
    const choices = memoryOnly
      ? Object.fromEntries(
          Object.entries(criteria).filter(([tag]) => tag === 'record' || tag === 'trash'),
        )
      : criteria;
    return questions.map(({ id, instructions }) => ({ id, instructions, criteria: choices }));
  }
  const [routes, memories] = await Promise.all([
    renderGroup(routing, false),
    renderGroup(memory, true),
  ]);
  return [...routes, ...memories];
}
