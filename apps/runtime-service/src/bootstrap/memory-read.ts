import type { ToolService } from '@hh/tools';
import { z } from 'zod';
import { ApplicationError, type JsonValue } from '@hh/contracts';
import type { MemoryService } from '@hh/memory';
const input = z.strictObject({
  path: z.string().min(1).max(512),
  from: z.number().int().positive().default(1),
  lines: z.number().int().min(1).max(120).default(120),
});
/** Route logical references without exposing filesystem paths or accepting another owner. */
export function withMemoryRead(
  remote: ToolService,
  local: () => Pick<MemoryService, 'get'> | undefined,
): ToolService {
  return {
    async list(context, runId, catalog) {
      return [
        ...(await remote.list(context, runId, catalog)).filter((x) => x.name !== 'memory_get'),
        {
          name: 'memory_get',
          description:
            '读取召回记忆全文。path 使用注入中的相对路径：local/<memoryId> 或 remote/memory/<file>.md。不是文件系统路径；from 从1起，lines最多120。',
          inputSchema: z.toJSONSchema(input, { target: 'draft-7', io: 'input' }) as Record<
            string,
            JsonValue
          >,
        },
      ];
    },
    async invoke(context, call) {
      if (call.name !== 'memory_get') return remote.invoke(context, call);
      const args = input.safeParse(call.input);
      const error = (code: string) => ({
        callId: call.callId,
        isError: true,
        output: { error: code },
      });
      if (!args.success) return error('invalid_input');
      const { path, from, lines } = args.data;
      if (!path.startsWith('local/'))
        return remote.invoke(context, {
          ...call,
          input: { ...args.data, path: path.replace(/^remote\//, '') },
        });
      const id = path.slice(6);
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) return error('invalid_path');
      const store = local();
      if (!store) return error('local_memory_unavailable');
      try {
        const doc = await store.get(context, id);
        if (!doc || doc.status === 'deleted')
          return {
            callId: call.callId,
            isError: false,
            output: { source: 'local', status: 'not_found', path },
          };
        const all = doc.content.split(/\r?\n/);
        const excerpt = all.slice(from - 1, from - 1 + lines).join('\n');
        let text = excerpt.slice(0, 12000);
        if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
        const returned = from > all.length ? 0 : text.split('\n').length;
        return {
          callId: call.callId,
          isError: false,
          output: {
            source: 'local',
            path,
            text,
            from,
            lines: returned,
            totalLines: all.length,
            truncated: text.length < excerpt.length || from - 1 + returned < all.length,
          },
        };
      } catch (e) {
        if (e instanceof ApplicationError) return error(e.code);
        throw e;
      }
    },
  };
}
