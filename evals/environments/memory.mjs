import { open as runtime } from './runtime.mjs';
import { document, memory } from '../adapters/memory.mjs';
export async function open(spec, context) {
  const handle = await runtime(spec, context);
  try {
    const client = memory(handle);
    for (const note of spec.notes) {
      const receipt = await client.upsert(document(note));
      if (receipt.status !== 'accepted') throw Error('Seed rejected');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
