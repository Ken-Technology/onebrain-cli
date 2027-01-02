// Task 33 (cloud, DEV-20381): the worker's start counts the active workspace keys with no recovery
// copy, as onebrain_worker, so it can say so where the keys are in a cloud key service.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createWorkspaceKey, LocalKeyStore } from '../../src/crypto/index.ts';
import { keysWithoutRecoveryCopy } from '../../src/crypto/recovery-count.ts';

let database: TestDatabase;
let admin: Db;
let keys: LocalKeyStore;
beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  keys = new LocalKeyStore(kekFile);
}, 120_000);
afterAll(() => database?.drop());

it('counts the active keys with no recovery copy, as the worker, and none that are revoked', async () => {
  const worker = database.connect('worker');
  expect(await keysWithoutRecoveryCopy(worker)).toBe(0);
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const workspace = async (slug: string) => {
    const [row] = await admin.execute<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`,
    );
    const id = row?.id as string;
    // Made with KEY_RECOVERY_PUBLIC_KEY unset: no recovery copy.
    await admin.transaction((tx) => createWorkspaceKey(tx, { keys }, id));
    return id;
  };
  await workspace('bare-one');
  await workspace('bare-two');
  const copied = await workspace('copied');
  const revoked = await workspace('revoked');
  await admin.execute(sql`
    update workspace_keys set recovery_wrapped_key = '\\x01'::bytea where workspace_id = ${copied}`);
  await admin.execute(
    sql`update workspace_keys set state = 'revoked' where workspace_id = ${revoked}`,
  );
  expect(await keysWithoutRecoveryCopy(worker)).toBe(2);
});
