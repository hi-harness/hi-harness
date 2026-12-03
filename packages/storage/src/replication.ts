/** A position in one primary tenure. A new primary must start a new epoch. */
export interface StorageReplicationPoint {
  readonly epoch: string;
  readonly sequence: number;
}

export interface StorageReplicationState {
  readonly role: 'primary' | 'follower';
  readonly point: StorageReplicationPoint;
  readonly retainedAfter: number;
}

/** An entire committed mutation, including any data needed to restore its derived indexes. */
export interface StorageReplicationFrame {
  readonly point: StorageReplicationPoint;
  readonly sha256: string;
  readonly data: Uint8Array;
}

export interface StorageReplicationPage {
  readonly head: StorageReplicationPoint;
  readonly frames: readonly StorageReplicationFrame[];
}

export type StorageReplicationValue = null | string | number | bigint | Uint8Array;

export interface StorageReplicationChange {
  readonly dataset: string;
  readonly keyFields: readonly string[];
  readonly before: Readonly<Record<string, StorageReplicationValue>> | null;
  readonly after: Readonly<Record<string, StorageReplicationValue>> | null;
}

export interface StorageReplicationActivation {
  readonly role: StorageReplicationState['role'];
  /** A primary starts at zero. A new follower starts at its verified snapshot position. */
  readonly start: StorageReplicationPoint;
  /** Required to change an initialized backend's epoch. */
  readonly expected?: StorageReplicationPoint;
}

/** Runtime owns routing and epoch negotiation. The backend owns durable capture and application. */
export interface StorageReplicationBackend {
  state(): Promise<StorageReplicationState | null>;
  /** Remove the legacy stream identified by a persisted, verified storage upgrade. */
  deactivate?(expected: Pick<StorageReplicationState, 'role' | 'point'>): Promise<void>;
  activate(input: StorageReplicationActivation): Promise<StorageReplicationState>;
  read(
    after: StorageReplicationPoint,
    options?: { readonly maxFrames?: number; readonly maxBytes?: number },
  ): Promise<StorageReplicationPage>;
  /** Dataset IDs that can be represented consistently in a baseline and its live stream. */
  projectableDatasets(): Promise<readonly string[]>;
  /** Decode only selected business datasets for auxiliary consumers. */
  project(
    frame: StorageReplicationFrame,
    datasets: readonly string[],
  ): Promise<readonly StorageReplicationChange[]>;
  apply(frame: StorageReplicationFrame): Promise<StorageReplicationPoint>;
  /** Only pass a position acknowledged durably by every consumer that still needs this epoch. */
  prune(through: StorageReplicationPoint): Promise<void>;
}
