/** Only explicitly referenced Memory credentials cross the installed host's environment boundary. */
export function selectedMemoryEnvironment(
  memory: unknown,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const settings = record(memory);
  const selected: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!settings || settings.enabled === false) return selected;
  const copy = (value: unknown) => {
    const name = record(value)?.apiKeyEnv;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
    const secret = environment[name];
    if (typeof secret === 'string') selected[name] = secret;
  };
  const embedding = record(settings.embedding);
  if (embedding?.provider === 'openai-compatible') copy(embedding);
  const graph = record(settings.graph);
  if (graph) copy(graph.llm);
  return selected;
}
