import { document, memory } from './memory.mjs';
export async function execute(handle, input, { capture }) {
  const client = memory(handle);
  const receipt = await client.upsert(document(input));
  capture({ receipt });
  const saved = await client.get(input.id);
  return {
    observation: {
      complete: true,
      receipt,
      id: saved.memoryId,
      revision: saved.revision,
      content: saved.content,
    },
  };
}
