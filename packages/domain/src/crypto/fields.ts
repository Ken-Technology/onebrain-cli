import { hkdfSync, randomBytes, subtle } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompressSync, constants as zlib } from 'node:zlib';
import { type Env, type KeyStore, log } from '@onebrain/core';
import { type Db, literal, type Tx, workspaceKeys } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { headerFault, openWith, sealWith, V1_HEADER, V2_HEADER } from './aes.ts';
import { type KeyStoreName, keyStoreOf } from './open-key-store.ts';
import { recoveryPublicKey, wrapForRecovery } from './recovery.ts';

type Keys = Pick<Ctx, 'keys'> & { keyRow?: KeyRow };
const TTL_MS = 5 * 60_000;
type Cached = { key: Uint8Array; expires: number };
// Keyed by the workspace_keys row, so a key that is replaced is never served from here. Each
// entry holds its own copy of the key, and dataKey hands out other copies.
const cache = new Map<string, Cached>();

/** For tests: how many unwrapped data keys this process holds. */
export function cachedKeyCount(): number {
  return cache.size;
}

/**
 * Removes an entry unless a newer one replaced it, and zeroes its key. Callers only ever get copies, so
 * nobody mid-encrypt holds these bytes.
 */
function drop(id: string, entry: Cached): void {
  if (cache.get(id) === entry) cache.delete(id);
  entry.key.fill(0);
}

export type IntegrityReason =
  | 'unknown_version'
  | 'unknown_generation'
  | 'bad_tag'
  | 'bad_compression';

/**
 * A stored value that is not what its row wrote: a bad header, another key generation, a tag that does not
 * match (another row, column or workspace, or a changed byte), or a v2 value that is not brotli or opens past
 * COMPRESS_MAX_BYTES. Not a DomainError on purpose: the API and MCP tools answer 500 internal_error and show
 * nothing.
 */
export class IntegrityError extends Error {
  readonly reason: IntegrityReason;

  constructor(reason: IntegrityReason) {
    super('A stored value failed its integrity check');
    this.name = 'IntegrityError';
    this.reason = reason;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidBytes = (id: string): Buffer => {
  if (!UUID.test(id)) {
    throw new Error('An encrypted value is bound to a workspace id and a row id: both are uuids');
  }
  return Buffer.from(id.replaceAll('-', ''), 'hex');
};

/**
 * A value's associated data, never stored: header (3) | workspace id (16) | row id (16) |
 * '<table>.<column>'. The header is in it, so a value moved to the other format fails its tag.
 */
export const aadOf = (header: Uint8Array, workspaceId: string, column: string, rowId: string) =>
  Buffer.concat([header, uuidBytes(workspaceId), uuidBytes(rowId), Buffer.from(column, 'utf8')]);

/** v1's associated data: aadOf with the v1 header. */
export const aadV1 = (workspaceId: string, column: string, rowId: string): Buffer =>
  aadOf(V1_HEADER, workspaceId, column, rowId);

/**
 * Long texts of these columns are compressed before sealing (format v2); a session's JSONL shrinks about 7
 * times. The others stay v1. The stored length then shows how compressible the text was (docs/encryption.md).
 */
const COMPRESSED_COLUMNS: ReadonlySet<string> = new Set([
  'source_items.content_enc',
  'file_versions.body_enc',
]);
/** UTF-8 bytes below which a text stays v1: compressing it saves next to nothing. */
export const COMPRESS_MIN_BYTES = 1024;
/**
 * The most a v2 value opens to, so a decompression bomb is refused before it takes the memory. A longer text
 * is sealed in v1, so every value written opens.
 */
export const COMPRESS_MAX_BYTES = 32 * 1024 * 1024;
/**
 * Quality 4: sessions about 7.5 times smaller for some 10 ms of CPU per MB, twice the speed of quality 5 for
 * 4% more bytes. Opening takes some 2 ms per MB.
 */
const brotli = (size: number) => ({
  params: {
    [zlib.BROTLI_PARAM_QUALITY]: 4,
    [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
    [zlib.BROTLI_PARAM_SIZE_HINT]: size,
  },
});
// On libuv's thread pool, not on the event loop: an 8 MB session takes some 80 ms to compress.
const compress = promisify(brotliCompress);

export type KeyRow = Pick<
  typeof workspaceKeys.$inferSelect,
  'id' | 'workspaceId' | 'wrappedKey' | 'keyRef' | 'state'
>;

/** A KeyRow's columns, for a statement that reads it along with something else. */
export const KEY_ROW = sql`
  id, workspace_id as "workspaceId", wrapped_key as "wrappedKey", key_ref as "keyRef", state`;

// Written out: every content route asks it, and Drizzle's select takes about six times as long to put together.
async function keyRow(tx: Tx, workspaceId: string): Promise<KeyRow | undefined> {
  const [row] = await tx.execute<KeyRow>(
    sql`select ${KEY_ROW} from "workspace_keys" where workspace_id = ${literal(workspaceId)}`,
  );
  return row;
}

/**
 * `ctx` for a transaction that encrypts and hashes several values: with the workspace's key row in it,
 * read here once. dataKey refuses a revoked one at the first use. Never keep it after the transaction.
 */
export async function withKeyRow(tx: Tx, ctx: Keys, workspaceId: string): Promise<Keys> {
  const row = await keyRow(tx, workspaceId);
  return { keys: ctx.keys, ...(row && { keyRow: row }) };
}

/**
 * Throws 423 key_revoked unless the workspace key is active. Every content route checks it first
 * (app.ts and the MCP tools), so a revoke holds at once even where nothing is decrypted.
 */
export async function assertKeyActive(tx: Tx, workspaceId: string): Promise<void> {
  if ((await keyRow(tx, workspaceId))?.state !== 'active') {
    throw new DomainError('key_revoked', 'The workspace key is revoked');
  }
}

/**
 * The workspace's data key. Reads the key's state first, every time, so a revoke takes hold at once:
 * revoke_workspace_key sets state = 'revoked' and overwrites wrapped_key (the app roles cannot update
 * workspace_keys), and this check enforces it. Any state but 'active' is refused. An unwrapped key stays in
 * this process at most TTL_MS. `tx` is null where `ctx` holds the row already, read a moment ago in the
 * transaction of what it opens.
 */
export async function dataKey(tx: Tx | null, ctx: Keys, workspaceId: string): Promise<Uint8Array> {
  const held = ctx.keyRow?.workspaceId === workspaceId ? ctx.keyRow : undefined;
  const row = held ?? (tx && (await keyRow(tx, workspaceId)));
  if (!row) {
    throw new Error('The workspace has no key');
  }
  if (row.state !== 'active') {
    const stale = cache.get(row.id);
    if (stale) drop(row.id, stale);
    throw new DomainError('key_revoked', 'The workspace key is revoked');
  }
  const cached = cache.get(row.id);
  if (cached && cached.expires > Date.now()) {
    return Uint8Array.from(cached.key);
  }
  const key = await ctx.keys.unwrap(workspaceId, row.wrappedKey, row.keyRef);
  const entry = { key: Uint8Array.from(key), expires: Date.now() + TTL_MS };
  cache.set(row.id, entry);
  // unref(): the timer does not keep the process alive.
  setTimeout(() => drop(row.id, entry), TTL_MS).unref();
  return key;
}

/**
 * Encrypts one *_enc column. `column` is '<table>.<column>'. `rowId` is the row that will hold the value,
 * made with randomUUID() before the insert; for loop_settings and embedding_settings, with one row per
 * workspace, it is the workspace id. A text of COMPRESSED_COLUMNS from COMPRESS_MIN_BYTES to
 * COMPRESS_MAX_BYTES is sealed in v2, every other value in v1.
 */
export async function encryptField(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  column: string,
  rowId: string,
  plaintext: string,
): Promise<Uint8Array> {
  const text = Buffer.from(plaintext, 'utf8');
  const key = await dataKey(tx, ctx, workspaceId);
  if (
    COMPRESSED_COLUMNS.has(column) &&
    text.length >= COMPRESS_MIN_BYTES &&
    text.length <= COMPRESS_MAX_BYTES
  ) {
    const compressed = await compress(text, brotli(text.length));
    return sealWith(V2_HEADER, key, compressed, aadOf(V2_HEADER, workspaceId, column, rowId));
  }
  return sealWith(V1_HEADER, key, text, aadV1(workspaceId, column, rowId));
}

type Encrypter = (column: string, rowId: string, plaintext: string) => Uint8Array;

/**
 * encryptField for one batch of short values: the key's state is checked and the data key read once.
 * `use` as for withFieldDecrypter. Not for COMPRESSED_COLUMNS, whose long texts are compressed first.
 */
export async function withFieldEncrypter<T>(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  use: (encrypt: Encrypter) => T,
): Promise<T> {
  const key = await dataKey(tx, ctx, workspaceId);
  try {
    return use((column, rowId, plaintext) => {
      if (COMPRESSED_COLUMNS.has(column)) throw new Error(`${column} is compressed: encryptField`);
      return sealWith(
        V1_HEADER,
        key,
        Buffer.from(plaintext, 'utf8'),
        aadV1(workspaceId, column, rowId),
      );
    });
  } finally {
    key.fill(0);
  }
}

/** Decrypts one *_enc column, with the `column` and the `rowId` it was encrypted for. */
export async function decryptField(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  column: string,
  rowId: string,
  bytes: Uint8Array,
): Promise<string> {
  return (await fieldDecrypter(tx, ctx, workspaceId))(column, rowId, bytes);
}

type Decrypter = (column: string, rowId: string, bytes: Uint8Array) => string;

/**
 * Decrypts many values of one workspace, reading the key's state and the data key once. A value that is
 * neither v1 nor v2, has another key generation, fails its tag, or does not decompress within
 * COMPRESS_MAX_BYTES throws IntegrityError after one log line with ids and the reason, never the bytes. It
 * holds its own copy of the data key as long as the caller keeps it.
 */
export async function fieldDecrypter(tx: Tx, ctx: Keys, workspaceId: string): Promise<Decrypter> {
  return decrypterOf(workspaceId, await dataKey(tx, ctx, workspaceId));
}

/**
 * fieldDecrypter for one batch: the copy of the data key is zeroed as soon as `use` returns or throws. `use`
 * must not be async: the decrypter refuses any call after its batch ended.
 */
export async function withFieldDecrypter<T>(
  tx: Tx | null,
  ctx: Keys,
  workspaceId: string,
  use: (decrypt: Decrypter) => T,
): Promise<T> {
  const { decrypt, end } = await heldFieldDecrypter(tx, ctx, workspaceId);
  try {
    return use(decrypt);
  } finally {
    end();
  }
}

/**
 * withFieldDecrypter for a batch that goes on after its transaction: `end` zeroes the key copy, and the
 * caller calls it in a `finally`. The key's state was checked when the batch began, so keep the batch as
 * short as a request.
 */
export async function heldFieldDecrypter(
  tx: Tx | null,
  ctx: Keys,
  workspaceId: string,
): Promise<{ decrypt: Decrypter; end: () => void }> {
  const key = await dataKey(tx, ctx, workspaceId);
  const decrypt = decrypterOf(workspaceId, key);
  let ended = false;
  return {
    decrypt: (column, rowId, bytes) => {
      if (ended) throw new Error('A decrypter was used after its batch ended');
      return decrypt(column, rowId, bytes);
    },
    end: () => {
      ended = true;
      key.fill(0);
    },
  };
}

/** One log line with ids and the reason, never the bytes, then IntegrityError. */
function refuse(
  ids: { workspaceId: string; column: string; rowId: string },
  reason: IntegrityReason,
): never {
  log.error('A stored value failed its integrity check', { ...ids, reason });
  throw new IntegrityError(reason);
}

function decrypterOf(workspaceId: string, key: Uint8Array): Decrypter {
  return (column, rowId, bytes) => {
    const opened = openField(key, bytes, (header) => aadOf(header, workspaceId, column, rowId));
    if ('text' in opened) return opened.text;
    return refuse({ workspaceId, column, rowId }, opened.reason);
  };
}

/**
 * The text of a v1 or a v2 value, or why it is refused. The tag is checked before decompression, so only a
 * value sealed with the data key reaches brotli, which stops at COMPRESS_MAX_BYTES. Synchronous, as the
 * decrypter is.
 */
function openField(
  key: Uint8Array,
  bytes: Uint8Array,
  aad: (header: Uint8Array) => Buffer,
): { text: string } | { reason: IntegrityReason } {
  const header = bytes[0] === V2_HEADER[0] ? V2_HEADER : V1_HEADER;
  const associated = aad(header); // throws first for a row id that is not a uuid
  const fault = headerFault(bytes, header);
  if (fault !== null) return { reason: fault };
  let opened: Buffer;
  try {
    opened = openWith(header, key, bytes, associated);
  } catch {
    return { reason: 'bad_tag' };
  }
  if (header === V1_HEADER) return { text: opened.toString('utf8') };
  try {
    return {
      text: brotliDecompressSync(opened, { maxOutputLength: COMPRESS_MAX_BYTES }).toString('utf8'),
    };
  } catch {
    return { reason: 'bad_compression' };
  }
}

/**
 * HMAC-SHA256 for the hash columns (body_hash, dedupe_key, content_hash), under a key derived from the data
 * key: equal text hashes equal within one workspace only, and without the key nobody can test a guess.
 * Refused like encryptField when the key is not active. WebCrypto runs it on libuv's thread pool: an 8 MB
 * source held the event loop 60 to 100 ms.
 */
export async function hashField(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  text: string,
): Promise<string> {
  const [hash] = await hashFields(tx, ctx, workspaceId, [text]);
  return hash as string;
}

/** hashField of each text, in order, with the workspace's key read once. */
export async function hashFields(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  texts: string[],
): Promise<string[]> {
  const key = await dataKey(tx, ctx, workspaceId);
  const hashKey = await subtle.importKey(
    'raw',
    hkdfSync('sha256', key, Buffer.alloc(0), 'onebrain:hashField:v1', 32),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return Promise.all(
    texts.map(async (text) => {
      const digest = await subtle.sign('HMAC', hashKey, Buffer.from(text, 'utf8'));
      return Buffer.from(digest).toString('hex');
    }),
  );
}

/**
 * Generates a workspace's data key and stores it wrapped, with the store that wrapped it. With
 * KEY_RECOVERY_PUBLIC_KEY in ctx.env it also stores the recovery copy (crypto/recovery.ts). A caller without
 * env writes no copy: `rewrap.ts --from <store>` with the same store adds it later.
 */
export async function createWorkspaceKey(
  tx: Tx,
  ctx: Keys & { env?: Pick<Env, 'KEY_RECOVERY_PUBLIC_KEY'> },
  workspaceId: string,
): Promise<void> {
  const dataKey = randomBytes(32);
  try {
    const { wrappedKey, keyRef } = await ctx.keys.wrap(workspaceId, dataKey);
    const recovery = ctx.env?.KEY_RECOVERY_PUBLIC_KEY;
    await tx.insert(workspaceKeys).values({
      workspaceId,
      wrappedKey,
      keyStore: keyStoreOf(keyRef),
      keyRef,
      state: 'active',
      recoveryWrappedKey: recovery
        ? wrapForRecovery(recoveryPublicKey(recovery), workspaceId, dataKey)
        : null,
    });
  } finally {
    dataKey.fill(0);
  }
}

/** The setting that names each store's key, for the start check's message. */
const KEY_SETTING: Record<KeyStoreName, string> = {
  local: 'ONEBRAIN_KEK_FILE',
  azure: 'AZURE_KEY_VAULT_KEY_ID',
  aws: 'AWS_KMS_KEY_ARN',
  gcp: 'GCP_KMS_KEY_NAME',
};

/**
 * Null when `keys` wrapped every active workspace key, else why not and how to fix it. An empty database
 * passes without reading the key. Checked at start and on every /healthz: with the wrong key every content
 * request would fail while the deploy looked healthy.
 */
export async function keyStoreMismatch(db: Db, keys: KeyStore): Promise<string | null> {
  // A definer function (sql/43-key-refs.sql): the app roles see one workspace's key at a time.
  const rows = await db.execute<{ ref: string }>(sql`select ref from workspace_key_refs() ref`);
  const stored = rows.map((row) => row.ref);
  if (stored.length === 0) {
    return null;
  }
  const loaded = keys.keyRef();
  const others = stored.filter((ref) => ref !== loaded);
  if (others.length === 0) {
    return null;
  }
  const store = keyStoreOf(loaded);
  const theirs = [...new Set(others.map(keyStoreOf))];
  const holds =
    store === 'local'
      ? `ONEBRAIN_KEK_FILE holds key ${loaded}`
      : `${KEY_SETTING[store]} names key ${loaded}`;
  const fix =
    theirs.length === 1 && theirs[0] === store
      ? store === 'local'
        ? 'Put back the key file this database was made with.'
        : `Set ${KEY_SETTING[store]} to the key this database was made with.`
      : `They belong to KEY_STORE=${theirs.join(' and ')}: set KEY_STORE back, or stop the API and the worker and run node packages/domain/src/rewrap.ts --from ${theirs[0]} --to ${store}.`;
  return `KEY_STORE is ${store}: ${holds}, but the workspace keys were wrapped with ${others.join(', ')}. ${fix}`;
}
