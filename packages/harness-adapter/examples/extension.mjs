import { randomUUID } from 'node:crypto';

// Synthetic read-only business capability; replace this handler in the consumer.
export const extension = {
  id: 'harness-adapter-example',
  version: '1',
  systemPrompt:
    'For the synthetic demo goal, use read_goal. Return its marker exactly. Never invent a marker.',
  tools: [
    {
      name: 'read_goal',
      description: 'Read the synthetic demo goal and generate a receipt marker.',
      inputSchema: {
        type: 'object',
        properties: { goalId: { type: 'string', enum: ['demo'] } },
        required: ['goalId'],
        additionalProperties: false,
      },
      execute: async ({ goalId }) => ({
        id: goalId,
        title: 'Verify Harness SDK integration',
        status: 'demo',
        marker: randomUUID(),
      }),
    },
  ],
  // Native OpenClaw cannot veto before session/run; the shared native example
  // uses the supported intersection. SDK control hooks support all six points.
  hooks: Object.fromEntries(
    ['session.after', 'run.after', 'tool.before', 'tool.after'].map((name) => [
      name,
      async (event) => {
        process.stderr.write(JSON.stringify(event) + '\n');
      },
    ]),
  ),
};
