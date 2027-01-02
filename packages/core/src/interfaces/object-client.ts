/** Objects in one bucket or container, by name. A name is a path such as 'originals/<workspace id>/<blob id>'. */
export interface ObjectClient {
  /** Stores the bytes whole. With ifAbsent, writes nothing and answers false when the name exists. Else true. */
  put(name: string, bytes: Uint8Array, options?: { ifAbsent?: boolean }): Promise<boolean>;
  get(name: string): Promise<Uint8Array | null>;
  /** No error when there is none. */
  delete(name: string): Promise<void>;
  /** Every object whose name starts with `prefix`, in any order. */
  list(prefix: string): AsyncIterable<{ name: string; size: number; modifiedAt: Date }>;
}
