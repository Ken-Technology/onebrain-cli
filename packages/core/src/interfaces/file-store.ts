/** Bytes stored by key, outside the database. A key is '<workspace id>/<blob id>'. */
export interface FileStore {
  /** Stores the bytes, whole or not at all. A key that is put again is replaced. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** Removes the bytes. No error when there are none. */
  delete(key: string): Promise<void>;
  /** Every stored key that starts with `prefix`: '' for all of them, or '<workspace id>/'. */
  list(prefix: string): AsyncIterable<{ key: string; size: number; modifiedAt: Date }>;
  /** The bytes free where the store writes, or null when it cannot tell. */
  free(): Promise<number | null>;
}
