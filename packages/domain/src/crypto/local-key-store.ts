import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { KeyStore } from '@onebrain/core';
import { open, seal } from './aes.ts';

/** Wraps workspace data keys with one key held in a file on the host (ONEBRAIN_KEK_FILE: 32 random bytes, base64). */
export class LocalKeyStore implements KeyStore {
  readonly #kekFile: string;
  #kek: Buffer | undefined;

  constructor(kekFile: string) {
    this.#kekFile = kekFile;
  }

  /** Read on first use, so building the store never touches the disk. */
  #key(): Buffer {
    if (!this.#kek) {
      const kek = Buffer.from(readFileSync(this.#kekFile, 'utf8').trim(), 'base64');
      if (kek.length !== 32) {
        throw new Error('The key in ONEBRAIN_KEK_FILE must be 32 bytes, base64-encoded');
      }
      this.#kek = kek;
    }
    return this.#kek;
  }

  /** local:<the first 8 hex digits of the key's SHA-256>. Stored with every key it wraps. */
  keyRef(): string {
    return `local:${createHash('sha256').update(this.#key()).digest('hex').slice(0, 8)}`;
  }

  async wrap(
    workspaceId: string,
    dataKey: Uint8Array,
  ): Promise<{ wrappedKey: Uint8Array; keyRef: string }> {
    return { wrappedKey: seal(this.#key(), dataKey, workspaceId), keyRef: this.keyRef() };
  }

  async unwrap(workspaceId: string, wrappedKey: Uint8Array, keyRef: string): Promise<Uint8Array> {
    if (keyRef !== this.keyRef()) {
      throw new Error(
        `The workspace key was wrapped with ${keyRef}, but ONEBRAIN_KEK_FILE holds ${this.keyRef()}`,
      );
    }
    return open(this.#key(), wrappedKey, workspaceId);
  }

  /**
   * Nothing outside the database to destroy: revoke_workspace_key sets state = 'revoked' and overwrites
   * wrapped_key, so later backups hold no copy of the wrapped key.
   */
  async revoke(_workspaceId: string): Promise<void> {}
}
