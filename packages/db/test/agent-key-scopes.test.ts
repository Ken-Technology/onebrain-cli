// AMEM-161: the check on a key's scopes takes the three over the coding agents, and nothing else new.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Db, SCOPES } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let admin: Db;
let workspace: string;
let agent: string;

/** Stores a key with these scopes, as the superuser: the check is all that stands in its way. */
const insert = (scopes: readonly string[]) =>
  admin
    .execute(sql`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      values (${workspace}, ${agent}, ${scopes.join(' ')}, 'x', ${sql.param([...scopes])}::text[])`)
    .then(
      () => 'ok',
      (error: { cause?: { constraint_name?: string } }) => error.cause?.constraint_name,
    );

beforeAll(async () => {
  database = await createTestDatabase({ migrate: true });
  admin = database.connect('admin');
  const [row] = await admin.execute<{ workspace: string; agent: string }>(sql`
    with o as (insert into organizations (name) values ('Kenso') returning id),
         w as (insert into workspaces (organization_id, name, slug)
               select id, 'Kenso', 'kenso' from o returning id),
         p as (insert into principals (kind, display_name, workspace_id, owner_kind)
               select 'agent', 'bot', id, 'workspace' from w returning id)
    select w.id as workspace, p.id as agent from w, p`);
  workspace = row?.workspace as string;
  agent = row?.agent as string;
});
afterAll(() => database?.drop());

it('takes each scope and all of them, and refuses one that is not there', async () => {
  for (const scope of SCOPES) expect([scope, await insert([scope])]).toEqual([scope, 'ok']);
  expect(await insert(SCOPES)).toBe('ok');
  for (const scope of ['agents', 'agents:write', 'agents:*', 'admin']) {
    expect([scope, await insert(['read', scope])]).toEqual([scope, 'agent_keys_scopes_check']);
  }
});
