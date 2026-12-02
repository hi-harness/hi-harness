export interface FileRef {
  workspace: string;
  relativePath: string;
}
export interface FileDigest {
  sha256: string;
  byteLength: number;
}
export interface LocalConfigReadOptions {
  /** Only a missing file is optional; malformed/unreadable/oversized files still fail. */
  optional?: boolean;
  maxBytes?: number;
}
/** 接口草案；当前无锁或原子写实现，不提供任何已验证的并发保证。 */
export interface FileStore {
  read(ref: FileRef): Promise<Uint8Array>;
  writeAtomic(ref: FileRef, content: Uint8Array): Promise<FileDigest>;
  withLock<T>(ref: FileRef, operation: () => Promise<T>): Promise<T>;
}
