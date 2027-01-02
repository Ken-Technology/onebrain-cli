// Originals' bytes: sealed for one workspace and one blob id, opened for no other.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import {
  decryptBytes,
  encryptBytes,
  encryptField,
  hashBytes,
  hashField,
  IntegrityError,
  LocalKeyStore,
  V1_OVERHEAD,
} from '../src/crypto/index.ts';
import { DomainError } from '../src/errors.ts';
import { testCaller } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let keys: LocalKeyStore;
let a: Caller;
let b: Caller;
const BYTES = randomBytes(4_096);

const seal = (caller: Caller, blobId: string, bytes: Uint8Array = BYTES) =>
  withPrincipal(app, caller, (tx) => encryptBytes(tx, { keys }, caller.workspaceId, blobId, bytes));
const open = (caller: Caller, blobId: string, sealed: Uint8Array) =>
  withPrincipal(app, caller, (tx) =>
    decryptBytes(tx, { keys }, caller.workspaceId, blobId, sealed),
  );
const hash = (caller: Caller, bytes: Uint8Array) =>
  withPrincipal(app, caller, (tx) => hashBytes(tx, { keys }, caller.workspaceId, bytes));

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  const kek = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kek, randomBytes(32).toString('base64'));
  keys = new LocalKeyStore(kek);
  const workspace = async (slug: string) => {
    const made = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: slug,
      ownerEmail: `${slug}@test`,
      workspace: slug,
    });
    return testCaller({
      principalId: made.ownerPrincipalId,
      workspaceId: made.workspaceId as string,
    });
  };
  a = await workspace('bytes-a');
  b = await workspace('bytes-b');
});
afterAll(() => database?.drop());
afterEach(() => vi.restoreAllMocks());

it('opens what it sealed, 31 bytes longer than the bytes and without them in the clear', async () => {
  const blobId = randomUUID();
  const sealed = await seal(a, blobId);
  expect(sealed.length).toBe(BYTES.length + V1_OVERHEAD);
  expect(Buffer.from(sealed).includes(BYTES.subarray(0, 32))).toBe(false);
  expect(Buffer.from(await open(a, blobId, sealed)).equals(BYTES)).toBe(true);
  // A fresh nonce each time: the same bytes never seal to the same value.
  expect(Buffer.from(await seal(a, blobId)).equals(Buffer.from(sealed))).toBe(false);
});

it('seals and opens the empty value', async () => {
  const blobId = randomUUID();
  const sealed = await seal(a, blobId, new Uint8Array());
  expect(sealed.length).toBe(V1_OVERHEAD);
  expect((await open(a, blobId, sealed)).length).toBe(0);
});

it('does not open for another blob id, and logs ids only', async () => {
  const blobId = randomUUID();
  const other = randomUUID();
  const sealed = await seal(a, blobId);
  const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
  await expect(open(a, other, sealed)).rejects.toBeInstanceOf(IntegrityError);
  expect(logged.mock.calls).toEqual([
    [
      'A stored value failed its integrity check',
      { workspaceId: a.workspaceId, column: 'file_blobs.bytes', rowId: other, reason: 'bad_tag' },
    ],
  ]);
});

it('does not open for another workspace', async () => {
  const blobId = randomUUID();
  const sealed = await seal(a, blobId);
  vi.spyOn(log, 'error').mockImplementation(() => {});
  await expect(open(b, blobId, sealed)).rejects.toMatchObject({ reason: 'bad_tag' });
});

it('does not open a value a field sealed for the same workspace and id', async () => {
  const blobId = randomUUID();
  const field = await withPrincipal(app, a, (tx) =>
    encryptField(tx, { keys }, a.workspaceId, 'file_versions.body_enc', blobId, 'text'),
  );
  vi.spyOn(log, 'error').mockImplementation(() => {});
  await expect(open(a, blobId, field)).rejects.toBeInstanceOf(IntegrityError);
});

it('does not open a value with one byte changed, or one cut short', async () => {
  const blobId = randomUUID();
  const sealed = await seal(a, blobId);
  vi.spyOn(log, 'error').mockImplementation(() => {});
  const flipped = Uint8Array.from(sealed);
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 1;
  await expect(open(a, blobId, flipped)).rejects.toMatchObject({ reason: 'bad_tag' });
  await expect(open(a, blobId, sealed.subarray(0, 10))).rejects.toMatchObject({
    reason: 'unknown_version',
  });
});

it('refuses an id that is not a uuid', async () => {
  await expect(seal(a, 'not-a-uuid')).rejects.toThrow(/uuids/);
});

it('hashes equal bytes equally in one workspace, differently in another, and not as hashField does', async () => {
  const text = Buffer.from('the same bytes', 'utf8');
  const first = await hash(a, text);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(await hash(a, text)).toBe(first);
  expect(await hash(a, Buffer.from('other bytes', 'utf8'))).not.toBe(first);
  expect(await hash(b, text)).not.toBe(first);
  const asField = await withPrincipal(app, a, (tx) =>
    hashField(tx, { keys }, a.workspaceId, 'the same bytes'),
  );
  expect(asField).not.toBe(first);
});

// Last: it revokes workspace b's key.
it('refuses all three with key_revoked once the workspace key is not active', async () => {
  const blobId = randomUUID();
  const sealed = await seal(b, blobId);
  await admin.$client`
    update workspace_keys set state = 'revoked', wrapped_key = '\\x'::bytea
     where workspace_id = ${b.workspaceId}`;
  // One after the other: a rejection nobody awaits yet would fail the run.
  const calls = [() => seal(b, blobId), () => open(b, blobId, sealed), () => hash(b, BYTES)];
  for (const call of calls) {
    const error = await call().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('key_revoked');
  }
});
