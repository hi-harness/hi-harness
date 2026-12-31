import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createEventDecisionService, createEventService } from '@hi-harness/events';
import { open } from '../environments/events.mjs';

const worker = fileURLToPath(import.meta.url);
const crashCode = 73;

function service({ storage, snapshot, mergeWindowMs }, accept) {
  return createEventService({
    storage,
    snapshot: async () => snapshot,
    mergeWindowMs: async () => mergeWindowMs,
    decision: createEventDecisionService({
      evaluate: async ({ questions }) => Object.fromEntries(questions.map(({ id }) => [id, 'do'])),
    }),
    receiver: { accept },
  });
}

// Only the disposable writer exits. Leave the sender's SQLite handle open and
// the receiver's receipt on disk, without returning an acknowledgement.
if (process.argv[1] === worker && process.argv[2] === '--crash-before-ack') {
  const { settings, trialId, event } = JSON.parse(await readFile('input.json', 'utf8'));
  const initial = await open(settings, { directory: process.cwd(), trialId });
  const sender = service(initial, async (_, delivery) => {
    await writeFile('accepted.json', JSON.stringify({ eventId, delivery }), { flag: 'wx' });
    process.exit(crashCode);
  });
  const { eventId } = await sender.ingest(initial.context, event);
  await sender.processPending(initial.context);
  await sender.processDeliveries(initial.context);
  throw Error('Receiver did not accept the event');
}

export async function execute(
  { directory, settings, trialId },
  { event },
  { signal, capture, trace },
) {
  await writeFile(join(directory, 'input.json'), JSON.stringify({ settings, trialId, event }), {
    flag: 'wx',
  });
  try {
    await promisify(execFile)(process.execPath, [worker, '--crash-before-ack'], {
      cwd: directory,
      signal,
    });
    throw Error('Sender exited normally before the crash');
  } catch (error) {
    if (error.code !== crashCode) throw error;
  }
  signal.throwIfAborted();
  const { eventId, delivery: first } = JSON.parse(
    await readFile(join(directory, 'accepted.json'), 'utf8'),
  );
  trace('sender.exited', { eventId, deliveryId: first.deliveryId, status: 'before-ack' });
  const retries = [];
  async function withSender(run) {
    const reopened = await open(settings, { directory, trialId });
    try {
      const sender = service(reopened, async (_, delivery) => {
        retries.push(structuredClone(delivery));
        const status = delivery.deliveryId === first.deliveryId ? 'duplicate' : 'accepted';
        trace('receiver.receipt', { eventId, deliveryId: delivery.deliveryId, status });
        return { batch_id: delivery.deliveryId, status };
      });
      return await run(sender, reopened.context);
    } finally {
      await reopened.close();
    }
  }
  const recovered = await withSender(async (sender, context) => {
    const restored = await sender.getDelivery(context, first.deliveryId);
    const checkpoint = {
      requestId: event.request_id,
      first,
      restored,
      completeByStage: { 'event-restore': true },
    };
    capture({ ...checkpoint, complete: false });
    await sender.processDeliveries(context);
    const accepted = (await sender.get(context, eventId))?.delivery ?? null;
    return { ...checkpoint, accepted };
  });
  signal.throwIfAborted();
  // Reopen once more to verify that accepting the duplicate also retired the queue entry.
  const final = await withSender(async (sender, context) => {
    await sender.processDeliveries(context);
    return (await sender.get(context, eventId))?.delivery ?? null;
  });
  return {
    observation: { ...recovered, retries, final, complete: true },
    usage: { complete: true, operations: [] },
  };
}
