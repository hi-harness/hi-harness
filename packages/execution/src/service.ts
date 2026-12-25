import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { dataScopeKey } from '@hi-harness/contracts';
import type {
  RequestContext,
  Run,
  RunOwner,
  RuntimeAdapter,
  RuntimeControlReceipt,
  RuntimeFailureReason,
  RuntimeEvent,
  RuntimeRunHandle,
} from '@hi-harness/contracts';
import { bounded, Deadline, expired as runExpired } from './deadline.js';
import { createAdmission } from './admission.js';
import type { ExecutionService, ExecutionServiceOptions } from './api.js';

interface RecordValue {
  principalId: string;
  run: Run;
  native?: RuntimeRunHandle;
  /** Only the original answer can still change. Never reopen a finished run. */
  replyPending?: true;
  /** Only retained if both writes to the conversation failed. */
  unsavedReply?: ReplyWrite;
  /** Absent only in records written before persisted native reconciliation. */
  runtimeProfileId?: string;
  requestHash: string;
}
type TextEvent = Extract<RuntimeEvent, { type: 'text' }>;
interface ReplyWrite {
  event: TextEvent;
  complete: boolean;
  /** Preserve a disconnected fragment as commentary even if its write is retried. */
  provisional?: boolean;
}
interface Observation {
  iterator: AsyncIterator<RuntimeEvent>;
  reading: Promise<IteratorResult<RuntimeEvent>> | undefined;
  // The last distinct text item is the reply. Earlier items are progress.
  items: Set<string>;
  latest?: string;
}

function observe(adapter: RuntimeAdapter, handle: RuntimeRunHandle): Observation {
  return {
    iterator: adapter.observe(handle)[Symbol.asyncIterator](),
    reading: undefined,
    items: new Set(),
  };
}

function trackText(stream: Observation, event: TextEvent) {
  if (!stream.items.has(event.itemId)) {
    stream.items.add(event.itemId);
    stream.latest = event.itemId;
  }
}

function steerKey({ inputId, attemptId }: { inputId?: string; attemptId?: string }) {
  return JSON.stringify([inputId, attemptId]);
}

interface Job {
  pendingSteers?: Set<string>;
  release?: () => void;
  budget?: Deadline;
  beforeSend?: AbortController;
  cancelOnSend?: boolean;
  recovery?: {
    completion: Promise<Run>;
    resolve: (run: Run) => void;
    abandon: () => void;
    iterator?: AsyncIterator<RuntimeEvent>;
    saving?: Promise<void>;
    reply?: TextEvent;
    streamSucceeded?: boolean;
    needsText?: boolean;
    finishText?: () => void;
    receipt?: Promise<unknown>;
  };
  interruption?: Promise<RuntimeControlReceipt>;
  adapter?: RuntimeAdapter;
  handle?: RuntimeRunHandle;
  work: Promise<void>;
}
const eventSliceMs = 16;

// Observation and reconciliation may finish in either order. Only the
// first confirmed outcome should return this run's place to the queue.
function release(job: Job) {
  const done = job.release;
  delete job.release;
  done?.();
}

// Some adapters only acknowledge an interruption once observation has
// started. Keep one request per handle and let observation proceed in parallel.
function interrupt(job: Job) {
  if (!job.adapter || !job.handle) throw new Error('execution_control_unavailable');
  if (!job.interruption) {
    const { adapter, handle } = job;
    job.interruption = Promise.resolve()
      .then(() => adapter.interrupt(handle))
      .catch((): RuntimeControlReceipt => ({ status: 'unknown' }))
      .then((receipt) => {
        if (receipt.status !== 'accepted') delete job.interruption;
        return receipt;
      });
  }
  return job.interruption;
}

async function finishObservation(iterator: AsyncIterator<RuntimeEvent>, terminal: boolean) {
  try {
    if (terminal && (await iterator.next()).done) return;
    await iterator.return?.();
  } catch {
    // Cleanup cannot change a recorded result or authorize a new dispatch.
  }
}

const collection = 'conversation-executions';
const active = (run: Run) =>
  ['queued', 'starting', 'running', 'awaiting_approval', 'cancelling'].includes(run.state);
export function createExecutionService(options: ExecutionServiceOptions): ExecutionService {
  const admission = createAdmission(options.maxConcurrentRuns ?? 4);
  const runTimeoutMs = options.runTimeoutMs ?? 60 * 60_000;
  if (!Number.isSafeInteger(runTimeoutMs) || runTimeoutMs <= 0 || runTimeoutMs > 2_147_483_647)
    throw new RangeError('invalid_run_timeout');
  const controlTimeoutMs = Math.min(runTimeoutMs, 5_000);
  const jobs = new Map<string, Job>();
  const unresolved = new Map<string, Job>();
  type Inspection = Awaited<ReturnType<RuntimeAdapter['reconcile']>>;
  // Bound the caller's wait, not the native read. A late receipt must still
  // finish the run even if the conversation has stopped polling.
  const reconciling = new Map<
    string,
    { completion: Promise<Run>; poll: Promise<Run | undefined> }
  >();
  const writing = new Map<string, Promise<Run>>();
  const lateReplies = new Map<string, { job: Job; done: Promise<void> }>();
  let closed = false;
  let acceptingHandles = true;
  const key = (context: RequestContext, id: string) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId, id]);
  async function read(context: RequestContext, id: string) {
    const row = await options.storage.transaction(context, (t) =>
      t.get<RecordValue>(collection, id),
    );
    if (row && row.value.principalId !== context.principalId)
      throw new Error('execution_forbidden');
    return row;
  }
  async function update(
    context: RequestContext,
    id: string,
    change: (record: RecordValue) => void,
  ) {
    return options.storage.transaction(context, async (t) => {
      const row = await t.get<RecordValue>(collection, id);
      if (!row || row.value.principalId !== context.principalId)
        throw new Error('execution_not_found');
      change(row.value);
      await t.put(collection, { id, expectedRevision: row.revision, value: row.value });
      return row.value;
    });
  }
  function stopRecovery(job: Job) {
    const recovery = job.recovery;
    recovery?.finishText?.();
    if (!recovery?.iterator) return;
    void finishObservation(recovery.iterator, false);
    delete recovery.iterator;
  }

  async function deliverReply(context: RequestContext, run: Run, reply: ReplyWrite) {
    // Retry the same idempotent event once, never the task.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const status = await options.onEvent(
          context,
          run.owner,
          run.runId,
          reply.event,
          reply.provisional,
        );
        return status === 'stale' ? 'stale' : 'saved';
      } catch (error) {
        options.onReplyError?.(context, run, error);
      }
    }
    return 'failed';
  }

  async function saveReply(context: RequestContext, run: Run, reply: ReplyWrite) {
    const status = await deliverReply(context, run, reply);
    if (status === 'stale') return false;
    await update(context, run.runId, (r) => {
      if (status === 'failed') {
        r.replyPending = true;
        r.unsavedReply = reply;
      } else {
        delete r.unsavedReply;
        if (reply.complete) delete r.replyPending;
      }
    });
    return status === 'saved';
  }

  function patchReply(context: RequestContext, run: Run, reply: ReplyWrite) {
    const k = key(context, run.runId);
    const patch = saveReply(context, run, reply)
      .then(() => run)
      .finally(() => writing.delete(k));
    writing.set(k, patch);
    return patch;
  }

  // A lookup may confirm success while the last text is still in flight.
  // Only the reply waits for the original stream. The queue can move on.
  async function finishReply(context: RequestContext, run: Run, job: Job, awaitingText: boolean) {
    const recovery = job.recovery!;
    recovery.needsText = awaitingText;
    if (!closed && recovery.iterator) {
      await bounded(
        controlTimeoutMs,
        () =>
          new Promise<void>((done) => {
            recovery.finishText = done;
          }),
      );
    }
    // A stream that ended without success cannot certify its last fragment.
    // A live reader stopped by the host still follows the bounded flush policy.
    const disconnected = !recovery.iterator && !closed && !recovery.streamSucceeded;
    stopRecovery(job);
    if (recovery.receipt) await recovery.receipt;
    if (!awaitingText) return false;
    // A successful terminal does not turn earlier progress into an answer.
    // With no fresh text, only the original handle can fill the gap.
    if (!recovery.reply?.text.trim()) return !!recovery.streamSucceeded;
    const saved = await saveReply(context, run, {
      event: recovery.reply,
      complete: !!recovery.streamSucceeded && !job.adapter?.reconcilePersisted,
      provisional: disconnected,
    });
    return disconnected && saved;
  }

  function nativeAnswer(run: Run, handle: RuntimeRunHandle, text: string): TextEvent {
    return {
      sequence: 0,
      nativeRunId: handle.nativeRunId,
      type: 'text',
      itemId: 'reconciled-' + run.runId,
      mode: 'replace',
      text,
    };
  }

  // Native observation and a manual check may confirm the same attempt in
  // either order. Only the winner publishes events and returns the slot.
  async function settle(
    context: RequestContext,
    run: Run,
    handle: RuntimeRunHandle,
    result: Inspection,
    job?: Job,
  ): Promise<Run> {
    const id = run.runId;
    const k = key(context, id);
    const recovery = job?.recovery;
    const pending = writing.get(k) ?? (job?.release ? undefined : recovery?.completion);
    const { state } = result;
    if (pending) {
      // A read can outlive even the final wait for text. Amend the same
      // answer without publishing another terminal or releasing another slot.
      const prior = await pending;
      if (
        !closed &&
        recovery?.streamSucceeded &&
        prior.state === 'succeeded' &&
        state === 'succeeded' &&
        result.text?.trim()
      ) {
        delete recovery.streamSucceeded;
        return patchReply(context, prior, {
          event: nativeAnswer(run, handle, result.text),
          complete: true,
        });
      }
      return prior;
    }
    if (closed || state === 'running' || state === 'unknown_outcome') return run;
    // Once the stream confirms success, an older inspection can only supply
    // its answer. It cannot turn that success into a failure or cancellation.
    if (recovery?.streamSucceeded && state !== 'succeeded') return run;
    const write = (async () => {
      if (recovery?.saving) await recovery.saving;
      if (recovery?.receipt) await recovery.receipt;
      // A native answer is complete. A status-only lookup needs the stream's
      // last text item, including its original append/replace semantics.
      const success = state === 'succeeded';
      const answer =
        success && result.text?.trim() ? nativeAnswer(run, handle, result.text) : undefined;
      const awaitingText = success && !answer && !!recovery?.iterator;
      const reply =
        answer ??
        (success && !awaitingText && recovery?.reply?.text.trim() ? recovery.reply : undefined);
      // A fresh stream item can be displayed on success, but a missed final
      // delta can still be repaired by an explicit check of the original run.
      const provisional = success && !answer && (!recovery?.streamSucceeded || !reply);
      const needsHistory =
        success && !answer && (provisional || !!job?.adapter?.reconcilePersisted);
      const replyWrite = reply && { event: reply, complete: !needsHistory, provisional };
      const unsaved = replyWrite && (await deliverReply(context, run, replyWrite)) === 'failed';
      await options.onEvent(
        context,
        run.owner,
        id,
        {
          sequence: 0,
          nativeRunId: handle.nativeRunId,
          type: 'terminal',
          state,
          ...(result.failureReason ? { failureReason: result.failureReason } : {}),
          ...(result.failureDetails ? { failureDetails: result.failureDetails } : {}),
        },
        provisional || !!unsaved,
      );
      const record = await update(context, id, (r) => {
        r.native ??= handle;
        r.run.state = state;
        if (needsHistory || unsaved) r.replyPending = true;
        if (unsaved) r.unsavedReply = replyWrite;
      });
      unresolved.delete(k);
      reconciling.delete(k);
      const confirmed = structuredClone(record.run);
      if (job) {
        release(job);
        job.recovery?.resolve(confirmed);
        // A complete answer can precede the receipt for an in-flight steer.
        // Drain that receipt without replacing the answer or holding a slot.
        if (awaitingText || (success && recovery?.iterator && job.pendingSteers?.size)) {
          const done = finishReply(context, run, job, awaitingText)
            .finally(() => lateReplies.delete(k))
            .then(async (checkHistory) => {
              // Missing text or a disconnected fragment may already have a
              // complete counterpart in history. Share one read with callers.
              if (checkHistory && !closed) await service.reconcile(context, id);
            })
            .catch((error) => options.onReplyError?.(context, run, error));
          lateReplies.set(k, { job, done });
        } else stopRecovery(job);
      }
      return confirmed;
    })().finally(() => writing.delete(k));
    writing.set(k, write);
    return write;
  }

  function recoverTimeout(
    context: RequestContext,
    run: Run,
    job: Job,
    sending: Promise<RuntimeRunHandle>,
    remember: (handle: RuntimeRunHandle) => Promise<void>,
    activeStream?: Observation,
  ) {
    // The last poll can finish before either the send receipt or the terminal event.
    let resolve!: (run: Run) => void;
    const completion = new Promise<Run>((done) => {
      resolve = done;
    });
    const recovery: NonNullable<Job['recovery']> = {
      completion,
      resolve,
      abandon: () => resolve({ ...run, state: 'unknown_outcome' }),
      ...(activeStream && { iterator: activeStream.iterator }),
    };
    job.recovery = recovery;
    void sending
      .then(async (handle) => {
        job.handle = handle;
        void interrupt(job);
        // Closing stops new work, but storage stays open while timeout writes drain.
        // Register this write before yielding so close() can join it.
        if (!activeStream && acceptingHandles)
          recovery.saving = remember(handle).catch(() => {
            // Settlement can persist the handle with the result.
          });
        // A fast cancellation must not be overwritten by the timeout record.
        await job.work;
        if (closed || !job.release) return stopRecovery(job);
        const stream = activeStream ?? observe(job.adapter!, handle);
        const { iterator } = stream;
        recovery.iterator = iterator;
        try {
          // Do not issue a second next() or lose the event already in flight.
          // Only publish text received after expiry if the attempt succeeds.
          while (!closed && recovery.iterator) {
            const { done, value: event } = await (stream.reading ?? iterator.next());
            stream.reading = undefined;
            if (closed || !recovery.iterator) return;
            if (done) break;
            if (
              event.type === 'steer_updated' ||
              (event.type === 'tool_started' && event.name === 'request_output')
            ) {
              recovery.receipt = options.onEvent(context, run.owner, run.runId, event);
              try {
                await recovery.receipt;
                if (event.type === 'steer_updated' && event.receipt.status !== 'unknown') {
                  job.pendingSteers?.delete(steerKey(event));
                  if (!job.pendingSteers?.size && !job.release && !recovery.needsText) return;
                }
              } finally {
                delete recovery.receipt;
              }
              continue;
            }
            if (event.type === 'text') {
              if (recovery.needsText === false) continue;
              trackText(stream, event);
              if (stream.latest !== event.itemId) continue;
              const reply = recovery.reply;
              if (reply?.itemId === event.itemId && event.mode === 'append')
                reply.text += event.text;
              else recovery.reply = { ...event, sequence: 0 };
              continue;
            }
            if (event.type !== 'terminal') continue;
            delete recovery.iterator;
            void finishObservation(iterator, true);
            if (event.state === 'succeeded') recovery.streamSucceeded = true;
            if (!job.release) return;
            if (event.state === 'unknown_outcome') break;
            if (event.state === 'succeeded') {
              // A stream terminal carries no answer. Give the original lookup
              // priority over partial text even when its caller has stopped waiting.
              const k = key(context, run.runId);
              const pending = reconciling.get(k);
              if (pending) await bounded(controlTimeoutMs, () => pending.completion);
              else if (!recovery.reply?.text.trim()) await service.reconcile(context, run.runId);
            }
            await settle(context, run, handle, event, job);
            return;
          }
        } finally {
          stopRecovery(job);
        }
        await checkDisconnected();
      })
      .catch(checkDisconnected);

    async function checkDisconnected() {
      if (closed || !job.handle || !job.release) return;
      // A dropped stream is not a cancellation. Check this attempt once,
      // sharing any lookup already in flight. Never send a replacement.
      await service.reconcile(context, run.runId).catch(() => {
        // The stored handle remains available to an explicit check.
      });
    }
  }

  const service: ExecutionService = {
    async submit(context, input) {
      if (closed) throw new Error('execution_closed');
      if (dataScopeKey(context.scope) !== dataScopeKey(input.context.scope))
        throw new Error('execution_scope_mismatch');
      if (input.owner.kind !== 'conversation') throw new Error('unsupported_run_owner');
      if (
        input.context.owner.kind !== 'conversation' ||
        input.owner.conversationId !== input.context.owner.conversationId ||
        !input.idempotencyKey
      )
        throw new Error('execution_owner_mismatch');
      const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const id = executionRunId(context, input.owner, input.idempotencyKey);
      let created = false;
      const run = await options.storage.transaction(context, async (t) => {
        const previous = await t.get<RecordValue>(collection, id);
        if (previous) {
          if (previous.value.principalId !== context.principalId)
            throw new Error('execution_forbidden');
          if (previous.value.requestHash !== requestHash)
            throw new Error('execution_idempotency_conflict');
          return previous.value.run;
        }
        const run: Run = {
          scope: structuredClone(context.scope),
          runId: id,
          attemptId: randomUUID(),
          owner: structuredClone(input.owner),
          state: 'queued',
          runtimeSessionId: input.runtimeSessionId,
        };
        await t.put(collection, {
          id,
          expectedRevision: null,
          value: {
            principalId: context.principalId,
            requestHash,
            run,
            runtimeProfileId: input.runtimeProfileId,
          } satisfies RecordValue,
        });
        created = true;
        return run;
      });
      if (created) {
        const controller = new AbortController();
        const job: Job = { work: Promise.resolve(), beforeSend: controller };
        jobs.set(key(context, id), job);
        job.work = (async () => {
          let knownTerminal = false;
          let observedTerminal = false;
          let timedOut = false;
          let dispatchStarted = false;
          let sending: Promise<RuntimeRunHandle> | undefined;
          let stream: Observation | undefined;
          const remember = async (handle: RuntimeRunHandle) => {
            job.handle = handle;
            await update(context, id, (r) => {
              r.native = handle;
            });
          };

          const deadline = input.context.latestStartAt;
          const expired = () => deadline !== undefined && Date.now() >= deadline;
          const delay = deadline === undefined ? Infinity : deadline - Date.now();
          const timeout =
            delay <= 2_147_483_647
              ? setTimeout(() => controller.abort(), Math.max(0, delay))
              : undefined;
          const checkStart = () => {
            if (closed || expired()) controller.abort();
            controller.signal.throwIfAborted();
          };
          try {
            checkStart();
            const slot = await admission.acquire(input.priority ?? 'background', controller.signal);
            if (slot) job.release = slot;
            checkStart();
            await update(context, id, (r) => {
              r.run.state = 'starting';
            });
            const budget = new Deadline(runTimeoutMs);
            job.budget = budget;
            const profile = options.runtimes
              .list(context)
              .find((p) => p.profileId === input.runtimeProfileId);
            if (!profile) throw new Error('runtime_profile_forbidden');
            job.adapter =
              options.runtimes.boundSessionAdapter?.(
                context,
                profile.profileId,
                input.runtimeSessionId,
              ) ??
              (await budget.wait(
                () => options.runtimes.acquire(context, profile),
                controller.signal,
              ));
            const adapter = job.adapter;
            const handle = await budget.wait(() => {
              checkStart();
              clearTimeout(timeout);
              delete job.beforeSend;
              dispatchStarted = true;
              sending = adapter.send({
                runId: id,
                attemptId: run.attemptId!,
                runtimeSessionId: input.runtimeSessionId,
                context: input.context,
              });
              return sending;
            });
            await remember(handle);
            if (closed || job.cancelOnSend) void interrupt(job);
            const pendingApprovals = new Set<string>();
            let yieldAt = performance.now() + eventSliceMs;
            const observation = observe(adapter, handle);
            stream = observation;
            while (!observedTerminal) {
              const { done, value: event } = await budget.wait(() => {
                observation.reading = observation.iterator.next();
                return observation.reading;
              });
              observation.reading = undefined;
              if (done) throw new Error('execution_stream_ended_without_result');
              if (event.type === 'text') trackText(observation, event);
              if (event.type === 'approval_required') pendingApprovals.add(event.approvalRef);
              if (event.type === 'approval_resolved') pendingApprovals.delete(event.approvalRef);
              await options.onEvent(context, input.owner, id, event);
              if (event.type === 'steer_updated' && event.receipt.status !== 'unknown')
                job.pendingSteers?.delete(steerKey(event));
              await update(context, id, (r) => {
                if (event.type === 'terminal') {
                  r.run.state = event.state;
                  observedTerminal = true;
                  knownTerminal = event.state !== 'unknown_outcome';
                } else if (event.type === 'started')
                  r.run.state = pendingApprovals.size ? 'awaiting_approval' : 'running';
                else if (event.type === 'approval_required') r.run.state = 'awaiting_approval';
                else if (event.type === 'approval_resolved')
                  r.run.state = pendingApprovals.size ? 'awaiting_approval' : 'running';
              });
              // A buffered adapter and synchronous SQLite can drain entirely in microtasks.
              // Give other turns' I/O and deadlines a chance between committed events.
              if (event.type !== 'terminal' && performance.now() >= yieldAt) {
                await setImmediate();
                yieldAt = performance.now() + eventSliceMs;
              }
            }
          } catch (error) {
            if (!observedTerminal) {
              timedOut = error === runExpired;
              if (timedOut && sending) {
                recoverTimeout(context, run, job, sending, remember, stream);
                stream = undefined; // Recovery now owns the iterator, including cleanup.
              }
              const state = dispatchStarted
                ? 'unknown_outcome'
                : controller.signal.aborted
                  ? 'cancelled'
                  : 'failed';
              let failureReason: RuntimeFailureReason | undefined;
              if (timedOut) failureReason = 'runtime_timeout';
              else if (dispatchStarted) failureReason = 'runtime_connection_lost';
              else if (state === 'failed') failureReason = 'runtime_preparation_failed';
              else if (expired()) failureReason = 'background_start_expired';
              await options.onEvent(context, input.owner, id, {
                nativeRunId: job.handle?.nativeRunId ?? null,
                sequence: 0,
                type: 'terminal',
                state,
                ...(failureReason && { failureReason }),
              });
              await update(context, id, (r) => {
                r.run.state = state;
              });
              knownTerminal = state !== 'unknown_outcome';
            }
          } finally {
            clearTimeout(timeout);
            job.budget?.close();
            // A disconnected adapter may still be running. Reconciliation owns
            // this slot until the original handle has a confirmed terminal state.
            if (!knownTerminal && (job.handle || (timedOut && sending)) && job.release)
              unresolved.set(key(context, id), job);
            else release(job);
            jobs.delete(key(context, id));
            // Let the producer finish its post-terminal bookkeeping. Calling
            // return() directly skips code after the last yield. Neither this
            // cleanup nor a stalled next() may hold up the execution queue.
            if (stream) void finishObservation(stream.iterator, observedTerminal);
          }
        })().catch(() => {
          /* Persisted native state is retained; never redispatch a failed delivery. */
        });
      }
      return structuredClone(run);
    },
    async get(context, id) {
      let record = (await read(context, id))?.value;
      if (!record) return null;
      if (active(record.run) && !jobs.has(key(context, id))) {
        record = await update(context, id, (r) => {
          if (!active(r.run) || jobs.has(key(context, id))) return;
          // A queued run has not crossed the durable pre-send boundary.
          r.run.state = r.run.state === 'queued' ? 'cancelled' : 'unknown_outcome';
        });
      }
      return structuredClone(record.run);
    },
    async canSteerCurrent(context, id) {
      if (!(await read(context, id))) throw new Error('execution_not_found');
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle) return false;
      return (await job.adapter.capabilities(job.handle)).supportsCurrentRunSteer === true;
    },
    async steer(context, id, instruction, options) {
      if (typeof instruction !== 'string' || !instruction.trim())
        throw new Error('execution_instruction_required');
      if (!(await read(context, id))) throw new Error('execution_not_found');
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle)
        return { status: 'not_supported', reason: 'run_not_active' };
      const token = options?.inputId ? steerKey(options) : undefined;
      if (token) (job.pendingSteers ??= new Set()).add(token);
      const receipt = await job.adapter.steer(job.handle, instruction, options);
      if (token && receipt.status !== 'unknown') job.pendingSteers?.delete(token);
      return receipt;
    },
    async cancel(context, id) {
      await read(context, id);
      const job = jobs.get(key(context, id));
      if (job?.beforeSend) {
        job.beforeSend.abort();
        await job.work;
        return service.reconcile(context, id);
      }
      if (!job) {
        const current = await service.get(context, id);
        if (current && !active(current)) return current;
        throw new Error('execution_control_unavailable');
      }
      if (!job.handle) {
        // send() has started, but the adapter has not returned its handle yet.
        job.cancelOnSend = true;
        const record = await update(context, id, (r) => {
          if (r.run.state === 'starting') r.run.state = 'cancelling';
        });
        return structuredClone(record.run);
      }
      const receipt = await bounded(controlTimeoutMs, () => interrupt(job));
      if (receipt?.status !== 'accepted') {
        // The stream can confirm cancellation before the control RPC returns.
        const current = await service.get(context, id);
        if (current && (!active(current) || !receipt)) return current;
        throw new Error('execution_control_unconfirmed');
      }
      return service.reconcile(context, id);
    },
    async hasPendingReply(context, id) {
      return !!(await read(context, id))?.value.replyPending;
    },
    async reconcile(context, id, profileId, onPending) {
      const run = await service.get(context, id);
      if (!run) throw new Error('execution_not_found');
      const k = key(context, id);
      const job = unresolved.get(k) ?? jobs.get(k);
      const replyOnly = run.state === 'succeeded';
      if (replyOnly && (job || lateReplies.has(k))) return run;
      if (!closed && (run.state === 'unknown_outcome' || replyOnly)) {
        const settling = writing.get(k);
        if (settling) return settling;
        if (job?.recovery && !job.handle) {
          onPending?.(job.recovery.completion);
          return run;
        }
        let pending = reconciling.get(k);
        if (!pending) {
          const completion = (async () => {
            let handle = job?.handle;
            let inspect: () => Promise<Inspection>;
            if (job?.adapter && handle) {
              inspect = () => job.adapter!.reconcile(handle!);
            } else {
              const record = (await read(context, id))!.value;
              if (closed || (replyOnly && !record.replyPending)) return run;
              if (record.runtimeProfileId && profileId && record.runtimeProfileId !== profileId)
                throw new Error('execution_profile_mismatch');
              if (replyOnly && record.unsavedReply)
                return patchReply(context, run, record.unsavedReply);
              const selected = record.runtimeProfileId ?? profileId;
              if (!record.native?.nativeRunId || !selected) return run;
              const profile = options.runtimes.list(context).find((p) => p.profileId === selected);
              if (!profile) throw new Error('runtime_profile_forbidden');
              handle = record.native;
              inspect = async () => {
                const adapter = await options.runtimes.acquire(context, profile);
                if (closed || !adapter.reconcilePersisted) return { state: 'unknown_outcome' };
                return adapter.reconcilePersisted(handle!);
              };
            }
            if (closed) return run;
            let result: Inspection;
            try {
              result = await inspect();
            } catch (error) {
              // A failed native read must not detach the conversation from
              // its recovery observer. Leave other errors visible to callers.
              if (!job?.recovery) throw error;
              if (closed || job.recovery.iterator || !job.release) return run;
              // Once disconnected there may be no other wake-up. Retry the
              // read once on the same adapter and handle, never the dispatch.
              try {
                result = await inspect();
              } catch {
                return run;
              }
            }
            if (replyOnly) {
              // A persisted read may only fill the missing answer, not reverse success.
              if (closed || result.state !== 'succeeded' || !result.text?.trim()) return run;
              return patchReply(context, run, {
                event: nativeAnswer(run, handle, result.text),
                complete: true,
              });
            }
            return settle(context, run, handle, result, job);
          })().finally(() => {
            reconciling.delete(k);
          });
          pending = { completion, poll: bounded(controlTimeoutMs, () => completion) };
          reconciling.set(k, pending);
        }
        const result = await pending.poll;
        if (result && result.state !== 'unknown_outcome') return result;
        const write = writing.get(k);
        if (write) return write;
        if (job?.recovery && !job.release) return job.recovery.completion;
        if (job?.recovery) onPending?.(job.recovery.completion);
        else if (!result) onPending?.(pending.completion);
        return run;
      }
      return run;
    },
    async respondUserInput(context, id, requestId, answers) {
      if (!(await read(context, id))) throw new Error('execution_not_found');
      const job = jobs.get(key(context, id));
      if (!job?.handle || !job.adapter?.respondUserInput)
        throw new Error('execution_control_unavailable');
      await job.adapter.respondUserInput(job.handle, requestId, answers);
    },
    async respondApproval(context, id, approvalId, decision) {
      await read(context, id);
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle) throw new Error('execution_control_unavailable');
      await job.adapter.respondApproval(job.handle, approvalId, decision);
    },
    isIdle() {
      return (
        jobs.size === 0 &&
        unresolved.size === 0 &&
        reconciling.size === 0 &&
        writing.size === 0 &&
        lateReplies.size === 0
      );
    },
    async close() {
      closed = true;
      for (const job of jobs.values()) {
        job.beforeSend?.abort();
        job.budget?.shorten(controlTimeoutMs);
        if (job.adapter && job.handle) void interrupt(job);
      }
      await Promise.allSettled([...jobs.values()].map((j) => j.work));
      // Drain writes already in progress, never a disconnected native reader.
      acceptingHandles = false;
      for (const job of unresolved.values()) stopRecovery(job);
      await Promise.allSettled(
        [...unresolved.values()].flatMap(({ recovery }) => [recovery?.saving, recovery?.receipt]),
      );
      await Promise.allSettled(writing.values());
      for (const { job } of lateReplies.values()) stopRecovery(job);
      await Promise.allSettled([...lateReplies.values()].map(({ done }) => done));
      // Wake readers without claiming that shutdown cancelled native work.
      for (const job of unresolved.values()) job.recovery?.abandon();
      reconciling.clear();
      unresolved.clear();
    },
  };
  return service;
}

/** Stable identity shared by the message owner and dispatcher, computed in one place. */
export function executionRunId(
  context: RequestContext,
  owner: RunOwner,
  idempotencyKey: string,
): string {
  if (owner.kind !== 'conversation') throw new Error('unsupported_run_owner');
  return createHash('sha256')
    .update(
      JSON.stringify([
        dataScopeKey(context.scope),
        context.principalId,
        owner.conversationId,
        idempotencyKey,
      ]),
    )
    .digest('hex');
}
