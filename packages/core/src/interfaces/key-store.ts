/** Wraps and unwraps each workspace's data key with a key the database never sees. */
export interface KeyStore {
  wrap(
    workspaceId: string,
    dataKey: Uint8Array,
  ): Promise<{ wrappedKey: Uint8Array; keyRef: string }>;
  unwrap(workspaceId: string, wrappedKey: Uint8Array, keyRef: string): Promise<Uint8Array>;
  revoke(workspaceId: string): Promise<void>;
  /** The keyRef wrap() stores: which key-encryption key this store holds. */
  keyRef(): string;
}
