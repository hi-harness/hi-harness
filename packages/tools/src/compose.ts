import type { ToolService } from './api.js';

/** Resolve providers at use time: ingestion is assembled after the Runtime's queue. */
export function combineToolServices(providers: () => readonly ToolService[]): ToolService {
  return {
    async list(context, runId, catalog) {
      const tools = (
        await Promise.all(providers().map((service) => service.list(context, runId, catalog)))
      ).flat();
      if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
        throw new Error('duplicate_tool');
      return tools;
    },
    async invoke(context, invocation) {
      for (const service of providers())
        if (
          (await service.list(context, invocation.runId)).some(
            (tool) => tool.name === invocation.name,
          )
        )
          return service.invoke(context, invocation);
      return { callId: invocation.callId, isError: true, output: { error: 'unknown_tool' } };
    },
  };
}
