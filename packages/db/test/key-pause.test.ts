import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Name = 'admin' | 'a' | 'aClaude' | 'bClaude';
let database: TestDatabase;
let seed: Sql; // superuser: policies and the key trigger do not apply
let app: Sql; // onebrain_app
let ws: string;
const who = {} as Record<Name, string>;
const owners: Partial<Record<Name, Name>> = { aClaude: 'a', bClaude: 'a' };

// Public key ids (12 characters). The secret hash is made at run time from a random value.
const FIRST = 'guardKey0001';
const SECOND = 'guardKey0002';
const THIRD = 'guardKey0003';
// The burst in note_key_guard_event (100-key-pause-daily.sql): GUARD_BURST_EVENTS in
// packages/domain/src/files/guard.ts, which this package cannot import.
const BURST = 50;

/** Runs fn as onebrain_app with the settings withPrincipal sets for this principal. */
function as<T>(name: Name, fn: (sql: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return app.begin(async (sql) => {
    await sql`select set_config('app.workspace_id', ${ws}, true),
                     set_config('app.principal_id', ${who[name]}, true),
                     set_config('app.acts_as', ${who[owners[name] ?? name]}, true)`;
    return fn(sql);
  }) as Promise<T>;
}
/** What note_key_guard_event answers: the window this event paused the key in, or null. */
const note = (name: Name, keyId: string) =>
  as(
    name,
    async (sql) =>
      (await sql`select note_key_guard_event(${keyId}) as tripped`)[0]?.tripped as string | null,
  );
const resume = (name: Name, keyId: string) =>
  as(name, (sql) => sql`select resume_agent_key(${keyId})`);
const state = async (keyId: string) => {
  const [row] = await seed`
    select paused_at is not null as paused, pause_reason as reason,
           cardinality(guard_events) as events
      from agent_keys where key_id = ${keyId}`;
  return { paused: row?.paused, reason: row?.reason, events: row?.events };
};
/** The SQLSTATE a call fails with, or 'no error'. */
const refusal = async (call: Promise<unknown>) => {
  try {
    await call;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return 'no error';
};

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app').$client;
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await seed`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'Kenso', 'kenso') returning id`;
  ws = workspace?.id;
  for (const [name, role] of [
    ['admin', 'admin'],
    ['a', 'editor'],
  ] as const) {
    const [row] = await seed`
      insert into principals (kind, display_name, email)
      values ('user', ${name}, ${`${name}@test`}) returning id`;
    await seed`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${ws}, ${row?.id}, ${role})`;
    who[name] = row?.id;
  }
  for (const name of ['aClaude', 'bClaude'] as const) {
    const [row] = await seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, 'user', ${who.a}) returning id`;
    who[name] = row?.id;
  }
  for (const keyId of [FIRST, SECOND, THIRD]) {
    await seed`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      values (${ws}, ${who.aClaude}, ${keyId},
              ${createHash('sha256').update(randomUUID()).digest('hex')},
              '{read,write,remember}'::text[])`;
  }
});
afterAll(() => database?.drop());

describe('note_key_guard_event', () => {
  it("counts 49 events and pauses the key at the 50th, which alone returns 'burst'", async () => {
    for (let i = 1; i < BURST; i++) expect(await note('aClaude', FIRST)).toBeNull();
    expect(await state(FIRST)).toEqual({ paused: false, reason: null, events: BURST - 1 });
    expect(await note('aClaude', FIRST)).toBe('burst');
    expect(await state(FIRST)).toEqual({ paused: true, reason: 'large_deletions', events: BURST });
  });

  it('refuses a key that is already paused with OBPAU and the time of the pause, and counts nothing more', async () => {
    // Hardening 17 (99-key-pause-state.sql): not OB403, so the API answers key_paused, not forbidden.
    expect(await refusal(note('aClaude', FIRST))).toBe('OBPAU');
    const failed = await note('aClaude', FIRST).catch((error: { detail?: string }) => error);
    const [row] = await seed`select paused_at from agent_keys where key_id = ${FIRST}`;
    expect((failed as { detail?: string }).detail).toBe(new Date(row?.paused_at).toISOString());
    expect(await state(FIRST)).toEqual({ paused: true, reason: 'large_deletions', events: BURST });
  });

  it('counts only events of the last 10 minutes toward the burst, and keeps older ones for the day', async () => {
    // Hardening 21 (100-key-pause-daily.sql): events older than 10 minutes stay for the daily window.
    // One short of the burst each time: 11 minutes old, then 9.
    await seed`
      update agent_keys
         set guard_events = array(select now() - interval '11 minutes'
                                    from generate_series(1, ${BURST - 1}::int))
       where key_id = ${SECOND}`;
    expect(await note('aClaude', SECOND)).toBeNull();
    expect(await state(SECOND)).toEqual({ paused: false, reason: null, events: BURST });
    await seed`
      update agent_keys
         set guard_events = array(select now() - interval '9 minutes'
                                    from generate_series(1, ${BURST - 1}::int))
       where key_id = ${SECOND}`;
    expect(await note('aClaude', SECOND)).toBe('burst');
  });

  it('counts only for the key of the agent that calls it', async () => {
    expect(await refusal(note('bClaude', THIRD))).toBe('OB403'); // another agent of the same owner
    expect(await refusal(note('a', THIRD))).toBe('OB403'); // the agent's owner, a person
    expect(await refusal(note('aClaude', 'noSuchKey012'))).toBe('OB403');
    expect(await state(THIRD)).toEqual({ paused: false, reason: null, events: 0 });
  });
});

describe('resume_agent_key', () => {
  it('is for a workspace admin only', async () => {
    expect(await refusal(resume('a', FIRST))).toBe('OB403'); // the owner, an editor
    expect(await refusal(resume('aClaude', FIRST))).toBe('OB403'); // the agent itself
    expect(await state(FIRST)).toEqual({ paused: true, reason: 'large_deletions', events: BURST });
  });

  it('clears the three columns, and the key counts from zero again', async () => {
    await resume('admin', FIRST);
    expect(await state(FIRST)).toEqual({ paused: false, reason: null, events: 0 });
    expect(await note('aClaude', FIRST)).toBeNull();
    expect(await state(FIRST)).toEqual({ paused: false, reason: null, events: 1 });
  });
});

describe('agent_key_pause and the grants', () => {
  it('reads the pause of one key with no workspace set, as sign-in does', async () => {
    const [paused] = await app`select paused_at, pause_reason from agent_key_pause(${SECOND})`;
    expect(paused?.paused_at).not.toBeNull();
    expect(paused?.pause_reason).toBe('large_deletions');
    const [open] = await app`select paused_at, pause_reason from agent_key_pause(${THIRD})`;
    expect([open?.paused_at, open?.pause_reason]).toEqual([null, null]);
    expect(await app`select * from agent_key_pause('noSuchKey012')`).toHaveLength(0);
  });

  it('leaves the columns to the three functions: the app role cannot write them, and public runs none', async () => {
    // An admin through the API's role: the policy lets an admin update a key, the trigger of
    // 22-agent-owners.sql refuses everything but a revoke.
    const direct = as(
      'admin',
      (sql) => sql`update agent_keys set paused_at = null where key_id = ${SECOND}`,
    );
    expect(await refusal(direct)).toBe('OB403');
    const functions = await seed`
      select p.proname, p.prosecdef, p.proconfig,
             has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('agent_key_pause', 'note_key_guard_event', 'resume_agent_key')
       order by p.proname`;
    expect(functions.map((row) => ({ ...row }))).toEqual(
      ['agent_key_pause', 'note_key_guard_event', 'resume_agent_key'].map((proname) => ({
        proname,
        prosecdef: true,
        proconfig: ['search_path=public, pg_temp'],
        open: false,
        app: true,
      })),
    );
  });
});
