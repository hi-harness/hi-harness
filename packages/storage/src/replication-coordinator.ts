import type { StorageBackend } from './backend.js';
import {
  storageMigrationAliases,
  storageMigrationFingerprintMatches,
  storageMigrationIdentityMatches,
  type StorageMigrationFingerprint,
  type StorageMigrationIdentity,
  type StorageMigrationRow,
  type StorageMigrationSnapshot,
} from './migration.js';
import type {
  StorageReplicationBackend,
  StorageReplicationChange,
  StorageReplicationPoint,
} from './replication.js';

/** A replaceable projection. The recipient commits each update with its durable receipt. */
export interface StorageAuxiliaryDelivery {
  state(): Promise<StorageReplicationPoint | null>;
  datasets(available: readonly string[]): readonly string[];
  accepts?(dataset: string, row: StorageMigrationRow): boolean;
  baseline(
    point: StorageReplicationPoint,
    datasets: readonly string[],
    batches: AsyncIterable<StorageAuxiliaryBatch>,
    signal: AbortSignal,
  ): Promise<StorageReplicationPoint>;
  apply(
    point: StorageReplicationPoint,
    changes: readonly StorageReplicationChange[],
    signal: AbortSignal,
  ): Promise<StorageReplicationPoint>;
}

interface StorageAuxiliaryBatch {
  readonly dataset: string;
  readonly rows: readonly StorageMigrationRow[];
}

export interface StorageSeed {
  readonly point: StorageReplicationPoint;
  readonly sourceIdentity: StorageMigrationIdentity;
  readonly targetIdentity: StorageMigrationIdentity;
  readonly fingerprint: StorageMigrationFingerprint;
  readonly previousPoint?: StorageReplicationPoint;
}

export type StorageReplicationProgress = 'migrating' | 'catching_up' | 'caught_up' | 'failed';

const idleDelay = 150;
const eagerDelay = 1;
const idlePruneDelay = 1_000;
const maxRetryDelay = 10_000;
const pageOptions = { maxFrames: 32, maxBytes: 8 * 1024 * 1024 };

export function pointsEqual(a: StorageReplicationPoint, b: StorageReplicationPoint): boolean {
  return a.epoch === b.epoch && a.sequence === b.sequence;
}

function assertReceipt(actual: StorageReplicationPoint, expected: StorageReplicationPoint): void {
  if (!pointsEqual(actual, expected)) throw new Error('storage_replication_receipt_mismatch');
}

export async function replayStoragePage(
  source: StorageReplicationBackend,
  after: StorageReplicationPoint,
  deliver: (
    frame: Awaited<ReturnType<StorageReplicationBackend['read']>>['frames'][number],
  ) => Promise<StorageReplicationPoint>,
  through?: StorageReplicationPoint,
): Promise<{ point: StorageReplicationPoint; head: StorageReplicationPoint }> {
  const { frames, head } = await source.read(after, pageOptions);
  if (head.epoch !== after.epoch || head.sequence < after.sequence)
    throw new Error('storage_replication_source_changed');
  const limit = through ?? head;
  if (limit.epoch !== head.epoch || limit.sequence > head.sequence)
    throw new Error('storage_replication_source_changed');
  let point = after;
  for (const frame of frames) {
    if (frame.point.sequence > limit.sequence) break;
    if (frame.point.epoch !== point.epoch || frame.point.sequence !== point.sequence + 1)
      throw new Error('storage_replication_gap');
    assertReceipt(await deliver(frame), frame.point);
    point = frame.point;
  }
  if (pointsEqual(point, after) && point.sequence < limit.sequence)
    throw new Error('storage_replication_gap');
  return { point, head: limit };
}

function selectDatasets(
  receiver: StorageAuxiliaryDelivery,
  available: readonly string[],
): readonly string[] {
  const selected = receiver.datasets(available);
  if (
    !Array.isArray(selected) ||
    new Set(selected).size !== selected.length ||
    selected.some((id) => !available.includes(id))
  )
    throw new Error('storage_auxiliary_invalid_dataset_selection');
  return [...selected];
}

function selectRow(
  receiver: StorageAuxiliaryDelivery,
  dataset: string,
  row: StorageMigrationRow | null,
): StorageMigrationRow | null {
  return row && (receiver.accepts?.(dataset, row) ?? true) ? row : null;
}

async function* selectedBatches(
  receiver: StorageAuxiliaryDelivery,
  snapshot: StorageMigrationSnapshot,
  datasets: readonly string[],
  signal: AbortSignal,
): AsyncGenerator<StorageAuxiliaryBatch> {
  for (const dataset of datasets) {
    for await (const rows of snapshot.readDataset(dataset)) {
      signal.throwIfAborted();
      const selected = rows.filter((row) => selectRow(receiver, dataset, row));
      if (selected.length) yield { dataset, rows: selected };
    }
  }
}

function snapshotPoint(snapshot: StorageMigrationSnapshot, epoch: string): StorageReplicationPoint {
  const point = snapshot.replicationPoint;
  if (point?.epoch !== epoch) throw new Error('storage_replication_snapshot_checkpoint_missing');
  return point;
}

interface Worker {
  readonly id: string;
  readonly kind: 'standard' | 'auxiliary';
  readonly controller: AbortController;
  progress: StorageReplicationProgress;
  applied?: StorageReplicationPoint;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
  work?: Promise<void>;
  suspended: boolean;
  datasets?: readonly string[];
}

interface CoordinatorOptions {
  readonly source: StorageBackend;
  readonly epoch: string;
  readonly target: (id: string) => StorageBackend | undefined;
  readonly seed: (id: string) => Promise<StorageSeed | undefined>;
  readonly recordSeed: (id: string, seed: StorageSeed) => Promise<void>;
  readonly mayRebaseline: (
    id: string,
    identity: StorageMigrationIdentity,
    previous: StorageReplicationPoint,
  ) => Promise<boolean>;
  readonly whileIdle: (prune: () => Promise<void>) => Promise<void>;
}

export class StorageReplicationCoordinator {
  readonly #workers = new Map<string, Worker>();
  readonly #source: StorageReplicationBackend;
  #closed = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #idleWork: Promise<void> | undefined;

  constructor(private readonly options: CoordinatorOptions) {
    const source = options.source.replication;
    if (!source || !options.source.migration) throw new Error('storage_replication_unavailable');
    this.#source = source;
  }

  maintainIdle(): void {
    if (this.#closed || this.#workers.size || this.#idleTimer || this.#idleWork) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#idleWork = this.#pruneIdle()
        .catch(() => {})
        .finally(() => {
          this.#idleWork = undefined;
          this.maintainIdle();
        });
    }, idlePruneDelay);
    this.#idleTimer.unref();
  }

  async #pruneIdle(): Promise<void> {
    const state = await this.#source.state();
    if (
      state?.role === 'primary' &&
      state.point.epoch === this.options.epoch &&
      state.point.sequence > state.retainedAfter
    )
      await this.options.whileIdle(() => this.#source.prune(state.point));
  }

  enroll(id: string, kind: Worker['kind']): void {
    if (this.#closed || this.#workers.has(id)) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    const worker: Worker = {
      id,
      kind,
      controller: new AbortController(),
      progress: 'catching_up',
      delay: idleDelay,
      suspended: false,
    };
    this.#workers.set(id, worker);
    this.#schedule(worker, eagerDelay);
  }

  async #head(): Promise<StorageReplicationPoint> {
    const state = await this.#source.state();
    if (state?.role !== 'primary' || state.point.epoch !== this.options.epoch)
      throw new Error('storage_replication_source_changed');
    return state.point;
  }

  async status(): Promise<ReadonlyMap<string, StorageReplicationProgress>> {
    if (this.#closed) return new Map();
    const head = await this.#head().catch(() => undefined);
    return new Map(
      [...this.#workers].map(([id, worker]) => [
        id,
        !head
          ? 'failed'
          : worker.progress === 'caught_up' &&
              (!worker.applied || !pointsEqual(head, worker.applied))
            ? 'catching_up'
            : worker.progress,
      ]),
    );
  }

  async withTargetRetirement<Result>(
    id: string,
    work: (leaveStaleCopy: boolean, caughtUp: boolean) => Promise<Result>,
    remainsActive: () => Promise<boolean>,
    mayAbandon: () => Promise<boolean>,
  ): Promise<Result> {
    const worker = this.#workers.get(id);
    if (!worker) return work(false, false);
    if (worker.suspended) throw new Error('storage_retirement_in_progress');
    worker.suspended = true;
    clearTimeout(worker.timer);
    try {
      await worker.work;
      const through = await this.#head();
      const target = this.options.target(id);
      const standard =
        worker.kind === 'standard'
          ? await target?.replication?.state().catch(() => undefined)
          : undefined;
      const receipt =
        worker.kind === 'standard'
          ? standard?.role === 'follower'
            ? standard.point
            : undefined
          : await target?.auxiliary?.state();
      const leaveStaleCopy = receipt?.epoch !== through.epoch && (await mayAbandon());
      if (!leaveStaleCopy && (!receipt || !pointsEqual(receipt, through)))
        throw new Error('storage_retirement_replication_pending');
      const result = await work(leaveStaleCopy, !leaveStaleCopy);
      this.forgetRetiredTarget(id);
      return result;
    } catch (error) {
      if (await remainsActive().catch(() => false)) {
        worker.suspended = false;
        this.#schedule(worker, eagerDelay);
      }
      throw error;
    }
  }

  /** The manager has confirmed the destination was durably retired under the fence. */
  forgetRetiredTarget(id: string): void {
    const worker = this.#workers.get(id);
    if (!worker?.suspended) return;
    clearTimeout(worker.timer);
    worker.controller.abort();
    this.#workers.delete(id);
    this.maintainIdle();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#idleTimer);
    const workers = [...this.#workers.values()];
    for (const worker of workers) {
      clearTimeout(worker.timer);
      worker.controller.abort();
    }
    await Promise.all([this.#idleWork, ...workers.map(({ work }) => work)]);
    this.#workers.clear();
  }

  #schedule(worker: Worker, delay: number): void {
    if (this.#closed || worker.suspended) return;
    worker.timer = setTimeout(() => {
      worker.work = this.#tick(worker).then(
        (eager) => {
          worker.delay = idleDelay;
          this.#schedule(worker, eager ? eagerDelay : idleDelay);
        },
        () => {
          worker.progress = 'failed';
          worker.delay = Math.min(worker.delay * 2, maxRetryDelay);
          this.#schedule(worker, worker.delay);
        },
      );
    }, delay);
    worker.timer.unref();
  }

  async #tick(worker: Worker): Promise<boolean> {
    const head = await this.#head();
    const target = this.options.target(worker.id);
    if (!target) throw new Error('storage_replication_target_unavailable');
    const after =
      worker.kind === 'standard'
        ? await this.#standardPosition(worker, target)
        : await this.#auxiliaryPosition(worker, target);
    const result =
      worker.kind === 'standard'
        ? await replayStoragePage(this.#source, after, (frame) => target.replication!.apply(frame))
        : await this.#deliverAuxiliary(worker, target.auxiliary!, after);
    worker.applied = result.point;
    worker.progress = pointsEqual(result.point, result.head) ? 'caught_up' : 'catching_up';
    await this.#prune(head);
    return worker.progress === 'catching_up';
  }

  async #standardPosition(
    worker: Worker,
    target: StorageBackend,
  ): Promise<StorageReplicationPoint> {
    const { replication, migration } = target;
    const source = this.options.source.migration!;
    if (!replication || !migration) throw new Error('storage_replication_target_unavailable');
    const current = await replication.state();
    if (current?.role === 'follower' && current.point.epoch === this.options.epoch)
      return current.point;
    if (current && (current.role !== 'follower' || !migration.rebaseline))
      throw new Error('storage_replication_target_needs_baseline');
    worker.progress = 'migrating';
    const [sourceIdentity, targetIdentity] = await Promise.all([
      source.identify(),
      migration.identify(),
    ]);
    if (storageMigrationAliases(sourceIdentity, targetIdentity))
      throw new Error('storage_migration_alias');
    if (current && !(await this.options.mayRebaseline(worker.id, targetIdentity, current.point)))
      throw new Error('storage_replication_target_needs_baseline');
    const pending = await this.options.seed(worker.id);
    const existing = await migration.inspect();
    if (
      !current &&
      pending &&
      !pending.previousPoint &&
      pending.point.epoch === this.options.epoch &&
      storageMigrationIdentityMatches(pending.sourceIdentity, sourceIdentity) &&
      storageMigrationIdentityMatches(pending.targetIdentity, targetIdentity) &&
      storageMigrationFingerprintMatches(existing, pending.fingerprint)
    )
      return (await replication.activate({ role: 'follower', start: pending.point })).point;

    const snapshot = await source.snapshot();
    try {
      const point = snapshotPoint(snapshot, this.options.epoch);
      if (!storageMigrationIdentityMatches(snapshot.sourceIdentity, sourceIdentity))
        throw new Error('storage_migration_identity_changed');
      await this.options.recordSeed(worker.id, {
        point,
        sourceIdentity: snapshot.sourceIdentity,
        targetIdentity,
        fingerprint: snapshot.fingerprint,
        ...(current ? { previousPoint: current.point } : {}),
      });
      const restored = current
        ? await migration.rebaseline!(snapshot, {
            previousPoint: current.point,
            targetIdentity,
            expectedTarget: existing,
          })
        : await migration.restore(snapshot);
      if (!storageMigrationFingerprintMatches(restored, snapshot.fingerprint))
        throw new Error('storage_migration_target_mismatch');
      if (current) {
        const committed = await replication.state();
        if (committed?.role !== 'follower') throw new Error('storage_replication_receipt_mismatch');
        assertReceipt(committed.point, point);
        return committed.point;
      }
      return (await replication.activate({ role: 'follower', start: point })).point;
    } finally {
      await snapshot.close();
    }
  }

  async #auxiliaryPosition(
    worker: Worker,
    target: StorageBackend,
  ): Promise<StorageReplicationPoint> {
    const receiver = target.auxiliary;
    if (!receiver) throw new Error('storage_auxiliary_delivery_unavailable');
    const current = await receiver.state();
    const source = this.options.source.migration!;
    if (current?.epoch === this.options.epoch) {
      worker.datasets ??= selectDatasets(receiver, await this.#source.projectableDatasets());
      return current;
    }
    worker.progress = 'migrating';
    const snapshot = await source.snapshot();
    try {
      const point = snapshotPoint(snapshot, this.options.epoch);
      const snapshotIds = new Set(snapshot.fingerprint.datasets.map(({ id }) => id));
      const projectable = await this.#source.projectableDatasets();
      const datasets = selectDatasets(
        receiver,
        projectable.filter((id) => snapshotIds.has(id)),
      );
      const { signal } = worker.controller;
      assertReceipt(
        await receiver.baseline(
          point,
          datasets,
          selectedBatches(receiver, snapshot, datasets, signal),
          signal,
        ),
        point,
      );
      worker.datasets = datasets;
      return point;
    } finally {
      await snapshot.close();
    }
  }

  async #deliverAuxiliary(
    worker: Worker,
    receiver: StorageAuxiliaryDelivery,
    after: StorageReplicationPoint,
  ) {
    const datasets = worker.datasets!;
    const allowed = new Set(datasets);
    return replayStoragePage(this.#source, after, async (frame) => {
      const signal = worker.controller.signal;
      signal.throwIfAborted();
      const changes = (await this.#source.project(frame, datasets)).flatMap((change) => {
        if (!allowed.has(change.dataset)) throw new Error('storage_auxiliary_unselected_dataset');
        const before = selectRow(receiver, change.dataset, change.before);
        const after = selectRow(receiver, change.dataset, change.after);
        return before || after ? [{ ...change, before, after }] : [];
      });
      return receiver.apply(frame.point, changes, signal);
    });
  }

  async #prune(head: StorageReplicationPoint): Promise<void> {
    const workers = [...this.#workers.values()];
    if (!workers.length || workers.some(({ applied }) => applied?.epoch !== head.epoch)) return;
    const sequence = workers.reduce(
      (minimum, { applied }) => Math.min(minimum, applied!.sequence),
      head.sequence,
    );
    const state = await this.#source.state();
    if (state?.point.epoch === head.epoch && sequence > state.retainedAfter)
      await this.#source.prune({ epoch: head.epoch, sequence });
  }
}
