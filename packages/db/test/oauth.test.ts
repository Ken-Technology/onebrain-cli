// DEV-32636: the apps that connect, their codes and their refresh tokens at the database level
// (sql/381-oauth.sql). Who may run which function, how long each thing lives, that two uses at once
// give one winner, whose key a token renews, and what is cleaned up.
import { randomUUID } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const TABLES = ['oauth_clients', 'oauth_codes', 'oauth_refresh_tokens'];
const BACK = 'https://app.test/callback';

let database: TestDatabase;
let admin: Db;
let app: Db;
let a: Caller; // the admin of workspace a
let b: Caller; // the admin of another workspace
let second: Caller; // another admin of workspace a
let agent: Caller; // an agent of a's admin

/** The rows, or the SQLSTATE the database refused with. */
async function run(caller: Caller | null, query: SQL): Promise<Record<string, unknown>[] | string> {
  try {
    if (!caller) return [...(await app.execute(query))];
    return [...(await withPrincipal(app, caller, (tx) => tx.execute(query)))];
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code ?? String(error);
  }
}
/** The hours until or since a row's time, to one decimal. */
const hours = (column: string) =>
  sql.raw(`round(abs(extract(epoch from ${column} - now())) / 3600, 1)::float`);
const count = async (table: string, where: SQL) => {
  const [row] = await admin.execute<{ n: number }>(
    sql`select count(*)::int as n from ${sql.identifier(table)} where ${where}`,
  );
  return row?.n;
};

const keep = (clientId: string) =>
  run(null, sql`select keep_oauth_client(${clientId}, 'App', array[${BACK}])`);
const addCode = (caller: Caller, clientId: string, hash: string) =>
  run(caller, sql`select add_oauth_code(${clientId}, ${hash}, ${BACK}, 'c', array['read']) as id`);
const useCode = (hash: string) => run(null, sql`select use_oauth_code(${hash}) as ok`);
const openCode = (hash: string) => run(null, sql`select * from open_oauth_code(${hash})`);
const trade = (caller: Caller, code: string, key: string, token: string) =>
  run(caller, sql`select trade_oauth_code(${code}, ${key}::uuid, ${token})`);
const openToken = (hash: string) => run(null, sql`select * from open_oauth_refresh_token(${hash})`);
const renew = (caller: Caller, hash: string, next: string = randomUUID()) =>
  run(
    caller,
    sql`select id, key_id, scopes
          from renew_oauth_key(${hash}, ${next}, 'new secret', now() + interval '30 days')`,
  );
const spent = (hash: string) => run(null, sql`select * from spent_oauth_grant(${hash})`);

/** A live key of the agent, as issueKey writes one. */
async function newKey(): Promise<string> {
  const [row] = await admin.$client`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
    values (${a.workspaceId}, ${agent.principalId}, ${randomUUID().slice(0, 12)}, 'old secret',
            ${['read']}) returning id`;
  return row?.id;
}
/** An app a's admin let in: the hashes of its used code and its refresh token, and its key. */
async function connection() {
  const [clientId, code, token] = [randomUUID(), randomUUID(), randomUUID()];
  await keep(clientId);
  await addCode(a, clientId, code);
  expect(await useCode(code)).toEqual([{ ok: true }]);
  const key = await newKey();
  expect(await trade(a, code, key, token)).toHaveLength(1);
  return { clientId, code, token, key };
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  const [person] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', 'second', 'second@test') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${person?.id}, 'admin')`;
  second = { ...a, principalId: person?.id, actsAs: person?.id };
  const [bot] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a@app', ${a.workspaceId}, 'user', ${a.principalId}) returning id`;
  agent = { ...a, kind: 'agent', principalId: bot?.id, ownerPrincipalId: a.principalId };
});
afterAll(() => database?.drop());

describe('who may run what', () => {
  it('gives onebrain_app the functions the API needs, and nobody else any', async () => {
    const rows = await admin.$client`
      select p.proname as name, has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
        from pg_proc p where p.proname like '%oauth%' order by 1`;
    const inside = ['put_oauth_refresh_token', 'sweep_oauth'];
    const names = [
      'add_oauth_code',
      'keep_oauth_client',
      'oauth_client',
      'open_oauth_code',
      'open_oauth_refresh_token',
      'put_oauth_refresh_token',
      'renew_oauth_key',
      'spent_oauth_grant',
      'sweep_oauth',
      'trade_oauth_code',
      'use_oauth_code',
    ];
    expect(rows.map((row) => ({ ...row }))).toEqual(
      names.map((name) => ({
        name,
        open: false,
        app: !inside.includes(name),
        worker: false,
        loop: false,
      })),
    );
  });

  it('lets no role read or write the tables', async () => {
    const rows = await admin.$client`
      select r.role, t.name, has_table_privilege(r.role, t.name, 'select, insert, update, delete') as may
        from unnest(array['onebrain_app', 'onebrain_worker', 'onebrain_loop']) r(role),
             unnest(${TABLES}::text[]) t(name)`;
    expect(rows).toHaveLength(9);
    expect(rows.filter((row) => row.may)).toEqual([]);
    expect(await run(a, sql`select 1 from oauth_codes`)).toBe('42501');
  });
});

describe('a code', () => {
  it('is for a member and a known app only, for 60 seconds and one use', async () => {
    const [clientId, hash] = [randomUUID(), randomUUID()];
    await keep(clientId);
    expect(await addCode(agent, clientId, randomUUID())).toEqual([{ id: null }]);
    const stranger = { ...b, workspaceId: a.workspaceId };
    expect(await addCode(stranger, clientId, randomUUID())).toEqual([{ id: null }]);
    expect(await addCode(a, randomUUID(), randomUUID())).toEqual([{ id: null }]);
    expect(await addCode(a, clientId, hash)).toEqual([{ id: expect.any(String) }]);
    const [row] = await admin.$client`
      select extract(epoch from expires_at - created_at)::int as seconds from oauth_codes
       where code_hash = ${hash}`;
    expect(row?.seconds).toBe(60);
    expect(await openCode(hash)).toMatchObject([
      { client_id: clientId, principal_id: a.principalId, workspace_slug: 'a' },
    ]);
    const both = await Promise.all([useCode(hash), useCode(hash)]);
    expect(both.flat()).toContainEqual({ ok: true });
    expect(both.flat()).toContainEqual({ ok: false });
    expect(await openCode(hash)).toEqual([]);
  });

  it('is over after its 60 seconds', async () => {
    const [clientId, hash] = [randomUUID(), randomUUID()];
    await keep(clientId);
    await addCode(a, clientId, hash);
    await admin.$client`update oauth_codes set expires_at = now() where code_hash = ${hash}`;
    expect(await openCode(hash)).toEqual([]);
    expect(await useCode(hash)).toEqual([{ ok: false }]);
  });

  it('is traded once, used, by its own person, for a key of their own agent', async () => {
    const [clientId, hash, key] = [randomUUID(), randomUUID(), await newKey()];
    await keep(clientId);
    await addCode(a, clientId, hash);
    expect(await trade(a, hash, key, randomUUID())).toBe('OB403'); // not used yet
    await useCode(hash);
    expect(await trade(b, hash, key, randomUUID())).toBe('OB403');
    const [other] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'team bot', ${a.workspaceId}, 'workspace') returning id`;
    const [foreign] = await admin.$client`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      values (${a.workspaceId}, ${other?.id}, ${randomUUID().slice(0, 12)}, 'x', ${['read']})
      returning id`;
    expect(await trade(a, hash, foreign?.id, randomUUID())).toBe('OB403');
    expect(await trade(a, hash, key, randomUUID())).toHaveLength(1);
    expect(await trade(a, hash, key, randomUUID())).toBe('OB403');
  });
});

describe('a refresh token', () => {
  it('lives 60 days and renews its key in place, once, for its own person', async () => {
    const { clientId, token, key } = await connection();
    const [row] = await admin.execute<{ left: number }>(
      sql`select ${hours('expires_at')} as left from oauth_refresh_tokens where token_hash = ${token}`,
    );
    expect(row?.left).toBe(60 * 24);
    expect(await openToken(token)).toEqual([
      { client_id: clientId, principal_id: a.principalId, workspace_slug: 'a' },
    ]);
    // A pause stays: it is lifted by an admin, never by the app itself.
    await admin.$client`update agent_keys set paused_at = now() where id = ${key}`;
    const next = randomUUID();
    const both = await Promise.all([renew(a, token, next), renew(a, token)]);
    expect(both.map((one) => one.length).sort()).toEqual([0, 1]);
    const [after] = await admin.$client`
      select secret_hash, paused_at is not null as paused,
             expires_at > now() + interval '29 days' as renewed from agent_keys where id = ${key}`;
    expect({ ...after }).toEqual({ secret_hash: 'new secret', paused: true, renewed: true });
    expect(await openToken(token)).toEqual([]);
  });

  it('renews nothing for another person, nor a key that was revoked', async () => {
    // A connection each: a refused try uses the token up, so a second one would prove nothing.
    const [other, sameTeam] = [await connection(), await connection()];
    expect(await renew(b, other.token)).toEqual([]);
    expect(await renew(second, sameTeam.token)).toEqual([]);
    const revoked = await connection();
    await admin.$client`update agent_keys set revoked_at = now() where id = ${revoked.key}`;
    expect(await openToken(revoked.token)).toEqual([]);
    expect(await renew(a, revoked.token)).toEqual([]);
    for (const { key } of [other, sameTeam, revoked]) {
      const [row] = await admin.$client`select secret_hash from agent_keys where id = ${key}`;
      expect(row?.secret_hash).toBe('old secret');
    }
  });
});

describe('a second use', () => {
  it('finds the live key a used code or token stands for, and nothing else', async () => {
    const { code, token, key } = await connection();
    const found = [
      { principal_id: a.principalId, workspace_slug: 'a', agent_id: agent.principalId },
    ];
    expect(await spent(code)).toMatchObject(found);
    expect(await spent(token)).toEqual([]); // not used yet
    await renew(a, token);
    expect(await spent(token)).toMatchObject(found);
    await admin.$client`update agent_keys set revoked_at = now() where id = ${key}`;
    expect([await spent(code), await spent(token), await spent(randomUUID())]).toEqual([
      [],
      [],
      [],
    ]);
  });
});

describe('cleaning up', () => {
  it('drops what is over with the next app that comes, and keeps the rest', async () => {
    const live = await connection();
    const old = await connection();
    const [unused, stale] = [randomUUID(), randomUUID()];
    await keep(unused);
    await keep(stale);
    await admin.$client`update oauth_clients set seen_at = now() - interval '1 day' where client_id = ${stale}`;
    await admin.$client`update oauth_clients set used_at = now() - interval '90 days' where client_id = ${old.clientId}`;
    // A used code is kept a day past its end: a second use of it still ends its key.
    await admin.$client`update oauth_codes set expires_at = now() - interval '23 hours' where code_hash = ${live.code}`;
    const over = await connection();
    await admin.$client`update oauth_codes set expires_at = now() - interval '1 day' where code_hash = ${over.code}`;
    await admin.$client`update oauth_refresh_tokens set expires_at = now() where token_hash = ${over.token}`;
    await keep(randomUUID());
    const clients = (id: string) => count('oauth_clients', sql`client_id = ${id}`);
    expect([
      await clients(live.clientId),
      await clients(unused),
      await clients(stale),
      await clients(old.clientId),
    ]).toEqual([1, 1, 0, 0]);
    const codes = (hash: string) => count('oauth_codes', sql`code_hash = ${hash}`);
    expect([await codes(live.code), await codes(over.code), await codes(old.code)]).toEqual([
      1, 0, 0,
    ]);
    const tokens = (hash: string) => count('oauth_refresh_tokens', sql`token_hash = ${hash}`);
    expect([await tokens(live.token), await tokens(over.token)]).toEqual([1, 0]);
  });

  it('keeps 1,000 apps nobody let in yet, the newest ones, and every other app', async () => {
    const { clientId } = await connection();
    await admin.$client`
      insert into oauth_clients (client_id, name, redirect_uris, seen_at)
      select 'flood ' || n, 'App', array['https://app.test/'], now() - n * interval '1 second'
        from generate_series(1, 1050) n`;
    await keep('the newest');
    expect(await count('oauth_clients', sql`used_at is null`)).toBe(1000);
    expect(await count('oauth_clients', sql`client_id in ('the newest', 'flood 1')`)).toBe(2);
    expect(await count('oauth_clients', sql`client_id = 'flood 1050'`)).toBe(0);
    expect(await count('oauth_clients', sql`client_id = ${clientId}`)).toBe(1);
  });
});
