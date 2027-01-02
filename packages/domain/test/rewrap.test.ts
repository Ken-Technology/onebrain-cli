// Task 09 (cloud, DEV-20381): rewrap.ts moves every workspace key from one key store to another,
// or back from the recovery copies, in one transaction on the admin connection.
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KeyStore } from '@onebrain/core';
import { closeDb, createDb, type Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { open, seal } from '../src/crypto/aes.ts';
import { createWorkspaceKey, keyStoreMismatch } from '../src/crypto/fields.ts';
import { LocalKeyStore } from '../src/crypto/local-key-store.ts';
import { openRecovery } from '../src/crypto/recovery.ts';
import { rewrapKeys } from '../src/rewrap.ts';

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
/** fakeCloud whose wrap fails after `count` calls, as a key service that stops answering. */
const failingAfter = (count: number): KeyStore => {
  const inner = fakeCloud('azure:kv-onebrain/workspaces/0456');
  let calls = 0;
  return {
    ...inner,
    wrap: async (workspaceId, dataKey) => {
      calls += 1;
      if (calls > count) throw new Error('Key Vault did not answer');
      return inner.wrap(workspaceId, dataKey);
    },
  };
};
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const publicDer = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const keys = new LocalKeyStore(kekFile()); // the key file the workspaces were made with
const vault = fakeCloud('azure:kv-onebrain/workspaces/0123abcd');
const freshFile = kekFile(); // the key file the recovery test moves the keys to
const fresh = new LocalKeyStore(freshFile);

let database: TestDatabase;
let admin: Db; // the superuser, as the command connects
let org: string;
let before: Record<string, string>; // each workspace's data key in hex, as made

/** A workspace whose key `store` wrapped, as bootstrap makes it: no recovery copy. */
async function workspace(slug: string, store: KeyStore): Promise<string> {
  const [row] = await admin.execute<{ id: string }>(sql`
    insert into workspaces (organization_id, name, slug) values (${org}, ${slug}, ${slug})
    returning id`);
  const id = row?.id as string;
  await admin.transaction((tx) => createWorkspaceKey(tx, { keys: store }, id));
  return id;
}
/** What revoke_workspace_key does, without an admin caller. */
const revoke = (workspaceId: string) =>
  admin.execute(sql`
    update workspace_keys set state = 'revoked', wrapped_key = '\\x'::bytea, recovery_wrapped_key = null
     where workspace_id = ${workspaceId}`);

type Row = {
  workspace_id: string;
  state: string;
  wrapped_key: Buffer;
  key_store: string;
  key_ref: string;
  recovery_wrapped_key: Buffer | null;
};
/** Every workspace key, active or not, by workspace. */
const rows = async () =>
  (
    await admin.execute<Row>(sql`
      select workspace_id, state, wrapped_key, key_store, key_ref, recovery_wrapped_key
        from workspace_keys order by workspace_id`)
  ).map((row) => ({ ...row }));
const active = async () => (await rows()).filter((row) => row.state === 'active');
/** Each active workspace's data key in hex, unwrapped with `store`. */
const dataKeys = async (store: KeyStore): Promise<Record<string, string>> =>
  Object.fromEntries(
    await Promise.all(
      (await active()).map(async (row) => [
        row.workspace_id,
        Buffer.from(await store.unwrap(row.workspace_id, row.wrapped_key, row.key_ref)).toString(
          'hex',
        ),
      ]),
    ),
  );
/** Each active workspace's data key in hex, opened from its recovery copy; null with none. */
const recovered = async (): Promise<Record<string, string | null>> =>
  Object.fromEntries(
    (await active()).map((row) => [
      row.workspace_id,
      row.recovery_wrapped_key
        ? Buffer.from(
            openRecovery(pair.privateKey, row.workspace_id, row.recovery_wrapped_key),
          ).toString('hex')
        : null,
    ]),
  );
const rewrap = (options: Omit<Parameters<typeof rewrapKeys>[0], 'databaseUrl'>) =>
  rewrapKeys({ databaseUrl: database.url, ...options });
/** Waits until no session of the app, worker or loop role is left on this database. */
async function untilClosed(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [row] = await admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database()
         and usename in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')`);
    if (row?.n === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('A connection of onebrain_app stayed open');
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const [row] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name) values ('Kenso') returning id`,
  );
  org = row?.id as string;
  for (const slug of ['one', 'two', 'three']) await workspace(slug, keys);
  await revoke(await workspace('revoked', keys)); // left as it is by every rewrap
  before = await dataKeys(keys);
});
afterAll(() => database?.drop());

describe('rewrapKeys', () => {
  it('moves every active key to another store in one go, with recovery copies; the data keys stay', async () => {
    const revokedBefore = (await rows()).filter((row) => row.state === 'revoked');
    expect(
      await rewrap({ from: { store: 'local', keys }, to: vault, recoveryPublicKey: publicPem }),
    ).toEqual({ rewrapped: 3, skipped: 0, keyRef: vault.keyRef() });
    for (const row of await active()) {
      expect(row).toMatchObject({ key_store: 'azure', key_ref: vault.keyRef() });
    }
    expect(await dataKeys(vault)).toEqual(before);
    expect(await recovered()).toEqual(before);
    expect((await rows()).filter((row) => row.state === 'revoked')).toEqual(revokedBefore);
    // The start check now wants the vault, and says how to go back.
    expect(await keyStoreMismatch(admin, vault)).toBeNull();
    expect(await keyStoreMismatch(admin, keys)).toBe(
      `KEY_STORE is local: ONEBRAIN_KEK_FILE holds key ${keys.keyRef()}, but the workspace keys were wrapped with ${vault.keyRef()}. They belong to KEY_STORE=azure: set KEY_STORE back, or stop the API and the worker and run node packages/domain/src/rewrap.ts --from azure --to local.`,
    );
  });

  it('does nothing the second time: every key is under the target already', async () => {
    const was = await rows();
    expect(await rewrap({ from: { store: 'local', keys }, to: vault })).toEqual({
      rewrapped: 0,
      skipped: 3,
      keyRef: vault.keyRef(),
    });
    expect(await rows()).toEqual(was);
  });

  it('goes back the other way, and keeps the recovery copies when no public key is given', async () => {
    const copies = (await active()).map((row) => row.recovery_wrapped_key);
    expect(await rewrap({ from: { store: 'azure', keys: vault }, to: keys })).toEqual({
      rewrapped: 3,
      skipped: 0,
      keyRef: keys.keyRef(),
    });
    for (const row of await active()) {
      expect(row).toMatchObject({ key_store: 'local', key_ref: keys.keyRef() });
    }
    expect(await dataKeys(keys)).toEqual(before);
    expect((await active()).map((row) => row.recovery_wrapped_key)).toEqual(copies);
  });

  it('changes nothing when one key fails: all or none', async () => {
    const was = await rows();
    await expect(rewrap({ from: { store: 'local', keys }, to: failingAfter(1) })).rejects.toThrow(
      'Key Vault did not answer',
    );
    expect(await rows()).toEqual(was);
  });

  it('refuses a store whose wrap answers with another keyRef than its own, and changes nothing', async () => {
    const was = await rows();
    const inner = fakeCloud('azure:kv-onebrain/workspaces/0789');
    // As an SDK that answers with its own key id: the key opens, but under a ref nothing else names.
    const unversioned: KeyStore = {
      ...inner,
      wrap: async (workspaceId, dataKey) => ({
        ...(await inner.wrap(workspaceId, dataKey)),
        keyRef: 'azure:kv-onebrain/workspaces',
      }),
      unwrap: (workspaceId, wrappedKey) => inner.unwrap(workspaceId, wrappedKey, inner.keyRef()),
    };
    await expect(rewrap({ from: { store: 'local', keys }, to: unversioned })).rejects.toThrow(
      'as azure:kv-onebrain/workspaces, not its keyRef azure:kv-onebrain/workspaces/0789',
    );
    expect(await rows()).toEqual(was);
  });

  it('refuses a store that does not give back the key it just wrapped, and changes nothing', async () => {
    const was = await rows();
    const forgetful: KeyStore = {
      ...fakeCloud('azure:kv-onebrain/workspaces/0abc'),
      unwrap: async () => randomBytes(32),
    };
    await expect(rewrap({ from: { store: 'local', keys }, to: forgetful })).rejects.toThrow(
      'did not give back the key of workspace',
    );
    expect(await rows()).toEqual(was);
  });

  it('refuses keys wrapped by another key than --from holds, and changes nothing', async () => {
    const was = await rows();
    const kms = fakeCloud('aws:arn:aws:kms:eu-central-1:111122223333:key/1234abcd');
    await expect(rewrap({ from: { store: 'aws', keys: kms }, to: vault })).rejects.toThrow(
      `was wrapped with ${keys.keyRef()}, but --from aws holds ${kms.keyRef()}`,
    );
    expect(await rows()).toEqual(was);
  });

  it('brings every key back from its recovery copy when the store is lost', async () => {
    expect(await rewrap({ from: { recovery: pair.privateKey }, to: fresh })).toEqual({
      rewrapped: 3,
      skipped: 0,
      keyRef: fresh.keyRef(),
    });
    expect(await dataKeys(fresh)).toEqual(before);
    // A key made without a copy, under yet another key file: nothing moves.
    const bare = await workspace('bare', new LocalKeyStore(kekFile()));
    const was = await rows();
    await expect(
      rewrap({ from: { recovery: pair.privateKey }, to: new LocalKeyStore(kekFile()) }),
    ).rejects.toThrow(`Workspace ${bare} has no recovery copy`);
    expect(await rows()).toEqual(was);
    await revoke(bare);
  });

  it('adds the recovery copy of a key made without one, rewrapping in place', async () => {
    const plain = await workspace('plain', fresh);
    expect((await recovered())[plain]).toBeNull();
    expect(
      await rewrap({
        from: { store: 'local', keys: fresh },
        to: fresh,
        recoveryPublicKey: publicDer,
      }),
    ).toEqual({ rewrapped: 4, skipped: 0, keyRef: fresh.keyRef() });
    const now = await dataKeys(fresh);
    expect(Object.keys(now)).toHaveLength(4);
    expect(await recovered()).toEqual(now);
  });

  it('refuses while the API, the worker or the loop is connected to the database', async () => {
    const api = createDb(database.appUrl, { max: 1 });
    try {
      await api.execute(sql`select 1`);
      await expect(rewrap({ from: { store: 'local', keys: fresh }, to: fresh })).rejects.toThrow(
        /^Stop the API and the worker first/,
      );
    } finally {
      await closeDb(api);
    }
    await untilClosed();
  });
});

describe('the command', () => {
  const script = fileURLToPath(new URL('../src/rewrap.ts', import.meta.url));
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [script, ...args],
        {
          env: {
            ...process.env,
            DATABASE_URL: database.url,
            KEY_STORE: '',
            KEY_RECOVERY_PUBLIC_KEY: '',
            AZURE_KEY_VAULT_KEY_ID: '',
            ...env,
          },
          timeout: 60_000,
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            stdout,
            stderr,
          }),
      );
    });
  const report = (stdout: string) => JSON.parse(stdout.trim().split('\n').at(-1) as string);

  it('answers its usage, exit 2, to arguments it cannot take', async () => {
    for (const args of [
      [],
      ['--from', 'recovery'],
      ['--from', 'local', '--recovery-key', '/nowhere.pem'],
      ['--from', 'vault'],
      ['--from', 'local', '--to', 's3'],
      ['--from', 'local', '--force'],
    ]) {
      const result = await run(args);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('Usage: node packages/domain/src/rewrap.ts --from');
    }
  });

  it('rewraps in place with the key file, writing the recovery copies, and prints one line', async () => {
    const result = await run(['--from', 'local'], {
      ONEBRAIN_KEK_FILE: freshFile,
      KEY_RECOVERY_PUBLIC_KEY: publicDer,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(report(result.stdout)).toEqual({
      from: 'local',
      to: 'local',
      rewrapped: 4,
      skipped: 0,
      keyRef: fresh.keyRef(),
    });
    expect(await recovered()).toEqual(await dataKeys(fresh));
  });

  it('says which KEY_STORE to set when --to is not the one set, and no warning while every key has a copy', async () => {
    const result = await run(['--from', 'local', '--to', 'local'], {
      ONEBRAIN_KEK_FILE: freshFile,
      KEY_STORE: 'aws',
      AWS_KMS_KEY_ARN: 'arn:aws:kms:eu-central-1:111122223333:key/1234abcd',
    });
    expect(result.code, result.stderr).toBe(0);
    expect(report(result.stdout)).toEqual({
      from: 'local',
      to: 'local',
      rewrapped: 4,
      skipped: 0,
      keyRef: fresh.keyRef(),
    });
    expect(result.stderr).toContain('Set KEY_STORE=local before you start the API and the worker.');
    expect(result.stderr).not.toContain('no recovery copy');
  });

  it('warns on standard error when it leaves active keys without a recovery copy', async () => {
    const plain = await workspace('plain-command', fresh);
    const result = await run(['--from', 'local'], { ONEBRAIN_KEK_FILE: freshFile });
    expect(result.code, result.stderr).toBe(0);
    expect(report(result.stdout)).toMatchObject({ rewrapped: 5, skipped: 0 });
    expect(result.stderr).toContain(
      'Active workspace keys with no recovery copy: 1. Set KEY_RECOVERY_PUBLIC_KEY and run node packages/domain/src/rewrap.ts --from local --to local to add them.',
    );
    await revoke(plain);
  });

  it('brings the keys back from the recovery key file under a new key file (acceptance step 9)', async () => {
    const want = await dataKeys(fresh);
    const privateFile = join(mkdtempSync(join(tmpdir(), 'onebrain-recovery-')), 'recovery.pem');
    writeFileSync(privateFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
    });
    const newFile = kekFile();
    const result = await run(
      ['--from', 'recovery', '--recovery-key', privateFile, '--to', 'local'],
      { ONEBRAIN_KEK_FILE: newFile },
    );
    expect(result.code, result.stderr).toBe(0);
    const moved = new LocalKeyStore(newFile);
    expect(report(result.stdout)).toEqual({
      from: 'recovery',
      to: 'local',
      rewrapped: 4,
      skipped: 0,
      keyRef: moved.keyRef(),
    });
    expect(await dataKeys(moved)).toEqual(want);
  });

  it('names a setting the target store needs and lacks, exit 1, and changes nothing', async () => {
    const was = await rows();
    const result = await run(['--from', 'local', '--to', 'azure'], {
      ONEBRAIN_KEK_FILE: kekFile(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('AZURE_KEY_VAULT_KEY_ID must be set when KEY_STORE is azure');
    expect(await rows()).toEqual(was);
  });
});
