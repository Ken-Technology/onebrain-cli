// Task 09 (cloud, DEV-20381): the store a workspace key records, its recovery copy, the revoke
// that clears it, and the start check's message.
import { createPublicKey, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type KeyStore, loadEnv } from '@onebrain/core';
import type { Caller, Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { open, seal } from '../src/crypto/aes.ts';
import { keyStoreMismatch } from '../src/crypto/fields.ts';
import { LocalKeyStore } from '../src/crypto/local-key-store.ts';
import { openRecovery, recoveryPublicKey } from '../src/crypto/recovery.ts';
import { createWorkspace } from '../src/identity/workspaces.ts';
import { deleteWorkspace } from '../src/lifecycle/delete.ts';
import { revokeWorkspaceKey } from '../src/lifecycle/revoke.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';

const kekFile = () => {
  const file = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(file, randomBytes(32).toString('base64'));
  return file;
};
/** A KeyStore standing in for a cloud one: a random key of its own and a keyRef with the cloud's prefix. */
const fakeCloud = (ref: string): KeyStore => {
  const kek = randomBytes(32);
  return {
    keyRef: () => ref,
    wrap: async (workspaceId, dataKey) => ({
      wrappedKey: seal(kek, dataKey, workspaceId),
      keyRef: ref,
    }),
    unwrap: async (workspaceId, wrappedKey, keyRef) => {
      if (keyRef !== ref) throw new Error(`This store holds ${ref}, not ${keyRef}`);
      return open(kek, wrappedKey, workspaceId);
    },
    revoke: async () => {},
  };
};
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const publicDer = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

let database: TestDatabase;
let admin: Db; // the superuser: row-level security does not apply
let app: Db; // onebrain_app, as the API
let keys: LocalKeyStore;
let ctx: Ctx;
let org: string;
let owner: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  keys = new LocalKeyStore(kekFile());
  ctx = {
    db: app,
    keys,
    env: loadEnv({ KEY_RECOVERY_PUBLIC_KEY: publicPem }),
    queue: { send: async () => 'job-id', insert: async () => null },
  } as unknown as Ctx;
  const one = async (query: SQL) =>
    ((await admin.execute<{ id: string }>(query))[0] as { id: string }).id;
  org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  owner = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'root@test', 'Root') returning id`,
  );
  await admin.execute(
    sql`insert into organization_members (organization_id, principal_id, role) values (${org}, ${owner}, 'owner')`,
  );
});
afterAll(() => database?.drop());

/** POST /v1/organizations/{organization}/workspaces as the owner, with `over` in the context. */
const newWorkspace = (slug: string, over: Partial<Ctx> = {}) =>
  createWorkspace(
    { ...ctx, ...over },
    {
      principalId: owner,
      email: 'root@test',
      displayName: 'Root',
      requestId: randomUUID(),
      via: 'rest',
    },
    { organization: org, name: slug, slug },
  );
const adminOf = (workspaceId: string, slug: string): Caller =>
  testCaller({ principalId: owner, workspaceId, workspaceSlug: slug, role: 'admin' });
type KeyRow = {
  state: string;
  wrapped_key: Buffer;
  key_store: string;
  key_ref: string;
  recovery_wrapped_key: Buffer | null;
};
const keyRow = async (workspaceId: string) =>
  (
    await admin.execute<KeyRow>(sql`
      select state, wrapped_key, key_store, key_ref, recovery_wrapped_key
        from workspace_keys where workspace_id = ${workspaceId}`)
  )[0] as KeyRow;

describe('the start check', () => {
  // First in the file, while every active key in this database is under `keys`.
  it('names the store in use, and how to fix what it finds', async () => {
    await newWorkspace('first');
    expect(await keyStoreMismatch(app, keys)).toBeNull();
    const otherFile = new LocalKeyStore(kekFile());
    expect(await keyStoreMismatch(app, otherFile)).toBe(
      `KEY_STORE is local: ONEBRAIN_KEK_FILE holds key ${otherFile.keyRef()}, but the workspace keys were wrapped with ${keys.keyRef()}. Put back the key file this database was made with.`,
    );
    const vault = fakeCloud('azure:kv-onebrain/workspaces/0123abcd');
    expect(await keyStoreMismatch(app, vault)).toBe(
      `KEY_STORE is azure: AZURE_KEY_VAULT_KEY_ID names key azure:kv-onebrain/workspaces/0123abcd, but the workspace keys were wrapped with ${keys.keyRef()}. They belong to KEY_STORE=local: set KEY_STORE back, or stop the API and the worker and run node packages/domain/src/rewrap.ts --from local --to azure.`,
    );
  });
});

describe('createWorkspaceKey', () => {
  it('records the store that wrapped the key and, with KEY_RECOVERY_PUBLIC_KEY, a recovery copy of the same data key', async () => {
    const made = await newWorkspace('alpha');
    const row = await keyRow(made.id);
    expect(row).toMatchObject({ state: 'active', key_store: 'local', key_ref: keys.keyRef() });
    const dataKey = Buffer.from(await keys.unwrap(made.id, row.wrapped_key, row.key_ref));
    const copy = row.recovery_wrapped_key as Buffer;
    expect(copy[0]).toBe(0x01);
    expect(copy.includes(dataKey)).toBe(false);
    expect(Buffer.from(openRecovery(pair.privateKey, made.id, copy)).equals(dataKey)).toBe(true);
    // Bound to its workspace, and opened by this private key only.
    expect(() => openRecovery(pair.privateKey, randomUUID(), copy)).toThrow(
      'The recovery key does not open the recovery copy of workspace',
    );
    const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(() => openRecovery(stranger, made.id, copy)).toThrow(
      `The recovery key does not open the recovery copy of workspace ${made.id}`,
    );
  });

  it('takes the public key as base64 SPKI DER too, and writes no copy without one', async () => {
    const der = await newWorkspace('beta', {
      env: loadEnv({ KEY_RECOVERY_PUBLIC_KEY: publicDer }),
    });
    const row = await keyRow(der.id);
    const dataKey = Buffer.from(await keys.unwrap(der.id, row.wrapped_key, row.key_ref));
    const copy = row.recovery_wrapped_key as Buffer;
    expect(Buffer.from(openRecovery(pair.privateKey, der.id, copy)).equals(dataKey)).toBe(true);
    const none = await newWorkspace('gamma', { env: loadEnv({}) });
    expect((await keyRow(none.id)).recovery_wrapped_key).toBeNull();
  });

  it('writes the copy for the workspace the bootstrap command makes, given the setting', async () => {
    const made = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: 'Bootstrapped',
      ownerEmail: 'boot@test',
      workspace: 'booted',
      env: { KEY_RECOVERY_PUBLIC_KEY: publicPem },
    });
    const id = made.workspaceId as string;
    const row = await keyRow(id);
    const dataKey = Buffer.from(await keys.unwrap(id, row.wrapped_key, row.key_ref));
    const copy = row.recovery_wrapped_key as Buffer;
    expect(Buffer.from(openRecovery(pair.privateKey, id, copy)).equals(dataKey)).toBe(true);
  });

  it("records a cloud store's name from its keyRef", async () => {
    const vault = fakeCloud('azure:kv-onebrain/workspaces/0123abcd');
    const made = await newWorkspace('delta', { keys: vault });
    expect(await keyRow(made.id)).toMatchObject({
      key_store: 'azure',
      key_ref: 'azure:kv-onebrain/workspaces/0123abcd',
    });
    // Revoked at once: every other test here wants the active keys under one store.
    await admin.execute(sql`
      update workspace_keys set state = 'revoked', wrapped_key = '\\x'::bytea
       where workspace_id = ${made.id}`);
  });
});

describe('recoveryPublicKey', () => {
  it('reads PEM and base64 SPKI DER, as loadEnv takes them', () => {
    for (const value of [publicPem, publicDer]) {
      expect(recoveryPublicKey(value).asymmetricKeyType).toBe('rsa');
    }
  });

  it('refuses a private key, a key that is not RSA of 2048 bits or more, and anything else', () => {
    const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => recoveryPublicKey(privatePem)).toThrow(
      'KEY_RECOVERY_PUBLIC_KEY holds a private key: put only the public half on a server',
    );
    // The public half of a pair of 1,024 bits, whose private half nobody kept.
    const half =
      'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCtTie5eON/+keDo3AEoNio2/EBMQ8AYA7zMSQYWwd+GK//8YgK5fdbRr6Ica6Be0lFIBycH8jOxJ8A4yy/7MbXvPdZ4R07fpOT5FoLy381Pq0JQWIDVW0Op8/eXoyfFBwpb0VN92Rpc3YMHQXVG0g/8edg+K05rRof23MXi32R6wIDAQAB';
    const small = createPublicKey({
      key: Buffer.from(half, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const edwards = generateKeyPairSync('ed25519').publicKey;
    for (const key of [small, edwards]) {
      expect(() =>
        recoveryPublicKey(key.export({ type: 'spki', format: 'pem' }).toString()),
      ).toThrow('KEY_RECOVERY_PUBLIC_KEY must be an RSA key of 2048 bits or more');
    }
    expect(() => recoveryPublicKey('not a key')).toThrow(
      'KEY_RECOVERY_PUBLIC_KEY is not a public key in PEM or base64 SPKI DER',
    );
  });
});

describe('revoking a workspace key', () => {
  it('clears its recovery copy with the wrapped key, and so does deleting the workspace', async () => {
    const revoked = await newWorkspace('epsilon');
    expect((await keyRow(revoked.id)).recovery_wrapped_key).not.toBeNull();
    await revokeWorkspaceKey(ctx, adminOf(revoked.id, 'epsilon'));
    const row = await keyRow(revoked.id);
    expect(row).toMatchObject({ state: 'revoked', recovery_wrapped_key: null });
    expect(row.wrapped_key).toHaveLength(0);

    const deleted = await newWorkspace('zeta');
    expect((await keyRow(deleted.id)).recovery_wrapped_key).not.toBeNull();
    await deleteWorkspace(ctx, adminOf(deleted.id, 'zeta'));
    expect(await keyRow(deleted.id)).toMatchObject({
      state: 'revoked',
      recovery_wrapped_key: null,
    });
  });
});
