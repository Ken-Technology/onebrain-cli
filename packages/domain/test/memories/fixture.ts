import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { createWorkspaceKey, LocalKeyStore } from '../../src/crypto/index.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

export type Fixture = Awaited<ReturnType<typeof setup>>;

export async function setup() {
  const database = await createTestDatabase();
  const admin = database.connect('admin'); // seeds rows and reads raw bytes
  const app = database.connect('app'); // onebrain_app: what the domain code runs as
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const sent: { name: string; data: unknown; committed: boolean }[] = [];
  // Records each job and whether its memory was already committed when it was sent.
  const send = async (name: string, data: unknown) => {
    const { ownerId } = data as { ownerId: string };
    const rows = await admin.execute(sql`select 1 from memories where id = ${ownerId}`);
    sent.push({ name, data, committed: rows.length === 1 });
    return 'job-id';
  };
  // Many jobs in one statement (a folder delete's): each recorded as send records it.
  const insert = async (name: string, jobs: { data: unknown }[]) => {
    for (const job of jobs) await send(name, job.data);
    return null;
  };
  const ctx: Ctx = {
    db: app,
    queue: { send, insert } as unknown as Ctx['queue'],
    keys: new LocalKeyStore(kekFile),
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };

  const one = async <T>(query: SQL) => (await admin.execute(query))[0] as T;
  const org = await one<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const workspace = async (slug: string) => {
    const { id } = await one<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${org.id}, ${slug}, ${slug}) returning id`,
    );
    await admin.transaction((tx) => createWorkspaceKey(tx, ctx, id));
    return id;
  };
  const kenso = await workspace('kenso');
  const other = await workspace('other');
  const user = async (email: string) => {
    const { id } = await one<{ id: string }>(
      sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', ${email}, ${email}, ${kenso}) returning id`,
    );
    for (const ws of [kenso, other]) {
      await admin.execute(
        sql`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${id}, 'editor')`,
      );
    }
    return id;
  };
  const a = await user('a@test');
  const b = await user('b@test');
  const { id: agentId } = await one<{ id: string }>(
    sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id) values ('agent', 'a-claude', ${kenso}, 'user', ${a}) returning id`,
  );

  const caller = (over: Partial<Caller>): Caller =>
    testCaller({
      kind: 'user',
      workspaceId: kenso,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: null,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'rest',
      ...over,
    });
  const asA = caller({ principalId: a, actsAs: a, displayName: 'a@test', email: 'a@test' });
  const asB = caller({ principalId: b, actsAs: b, displayName: 'b@test', email: 'b@test' });
  const asAgent = caller({
    principalId: agentId,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    ownerPrincipalId: a,
    actsAs: a,
  });
  const asAInOther = { ...asA, workspaceId: other, workspaceSlug: 'other' };

  const close = () => database.drop(); // closes admin and app too
  const { appUrl } = database; // for a test that counts what Postgres is sent (../wire.ts)
  return {
    admin,
    appUrl,
    ctx,
    sent,
    kenso,
    other,
    a,
    b,
    agentId,
    asA,
    asB,
    asAgent,
    asAInOther,
    close,
  };
}
