// The statement that ranks memories is prepared: a connection of the pool keeps it, and Postgres may keep
// one plan of it for all who use that connection (PREPARED, packages/db/src/client.ts, DEV-35179). Each
// run must still be filtered for the caller of that run. Here every caller shares ONE connection, and each
// answer is compared with that of a connection that prepares nothing. From the change's security review.
import { randomUUID } from 'node:crypto';
import {
  type Caller,
  closeDb,
  createDb,
  type Db,
  withPrincipal,
  withPrincipalReading,
} from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const MODEL = 'qwen3-embedding-0.6b-int8';
let fx: Fixture;
let b: Caller;
let bId: string;
let rule: string;
let one: Db; // the app role, one connection, prepares
let plain: Db; // the app role, one connection, prepares nothing
let axis = 10;
const ids: Record<'free' | 'ruled' | 'shut' | 'mine' | 'elsewhere', string> = {} as never;

type Place = { workspace?: string; path?: string; mine?: boolean; keys?: string[] };

async function memory(text: string, similarity: number, place: Place = {}): Promise<string> {
  const vector = basis(axis++).map((v) => v * Math.sqrt(1 - similarity ** 2));
  vector[0] = similarity;
  const [id, chunk] = [randomUUID(), randomUUID()];
  const ws = place.workspace ?? fx.kenso;
  const path = place.path ?? 'clients/acme';
  await fx.admin.transaction(async (tx) => {
    const sealed = async (column: string, row: string) =>
      Buffer.from(await encryptField(tx, fx.ctx, ws, column, row, text));
    await tx.execute(sql`
      insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            author_principal_id, dedupe_key, source_tier)
      values (${id}, ${ws},
              ${place.mine ? null : sql`(select id from nodes where workspace_id = ${ws} and path = ${path})`},
              ${place.mine ? fx.a : null}, ${await sealed('memories.text_enc', id)}, 'accepted', ${fx.a}, ${id}, 1)`);
    await tx.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                          text_enc, search)
      select ${chunk}, workspace_id, 'memory', id, folder_node_id, owner_principal_id, 0,
             ${await sealed('chunks.text_enc', chunk)}, to_tsvector('english', ${text})
        from memories where id = ${id}`);
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select workspace_id, id, node_id, owner_principal_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
        from chunks where id = ${chunk}`);
  });
  if (place.keys) {
    await fx.admin.execute(
      sql`update memories set access_keys = ${`{${place.keys.join(',')}}`}::uuid[] where id = ${id}`,
    );
  }
  return id;
}

const everyId = () => Object.values(ids).map((id) => ({ kind: 'memory' as const, id }));
const nameOf = (key: string) =>
  (Object.entries(ids).find(([, id]) => key === `memory:${id}`)?.[0] ?? key) as string;

/** What loadFactors gives `caller` over `db` for all five ids: by name, with each one's factors. */
async function factors(db: Db, caller: Caller, evidence: boolean, reading = false) {
  const read = (tx: Parameters<Parameters<typeof withPrincipal>[2]>[0]) =>
    loadFactors(tx, everyId(), undefined, undefined, evidence);
  const found = reading
    ? await withPrincipalReading(
        db,
        caller,
        async () => null,
        (tx) => read(tx),
      )
    : await withPrincipal(db, caller, read);
  return Object.fromEntries(
    [...found.entries()].map(([key, value]) => [nameOf(key), value]).sort(),
  );
}

/** The same over both connections, compared; the names it gave. */
async function seen(caller: Caller, label: string): Promise<string[]> {
  let names: string[] = [];
  for (const evidence of [false, true]) {
    for (const reading of [false, true]) {
      const kept = await factors(one, caller, evidence, reading);
      const fresh = await factors(plain, caller, evidence, reading);
      expect(kept, `${label} evidence=${evidence} reading=${reading}`).toEqual(fresh);
      names = Object.keys(kept);
    }
  }
  return names;
}

const plans = async () =>
  (
    await one.execute<{ statement: string; generic_plans: number; custom_plans: number }>(sql`
      select statement, generic_plans::int as generic_plans, custom_plans::int as custom_plans
        from pg_prepared_statements where statement like '%from memories m%' order by statement`)
  ).map(({ generic_plans, custom_plans }) => ({ generic_plans, custom_plans }));

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('clients/secret/x.md', 'start');
  await fx.file('clients/acme/x.md', 'start', { caller: fx.asAInOther });
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  bId = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${bId}, 'editor')`);
  b = { ...fx.asA, principalId: bId, actsAs: bId, displayName: 'b@test', email: 'b@test' };
  await fx.admin.execute(sql`
    update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    select ${fx.kenso}, id, 'principal', ${fx.a}, 'edit', ${fx.a}
      from nodes where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  const [made] = await fx.admin.execute<{ id: string }>(sql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[])
    returning id`);
  rule = made?.id as string;
  ids.free = await memory('The heron counts on the ledger', 0.6);
  ids.ruled = await memory('The heron ledger rule', 0.9, { keys: [rule] });
  ids.shut = await memory('The heron ledger shut', 0.85, { path: 'clients/secret' });
  ids.mine = await memory('The heron ledger mine', 0.8, { mine: true });
  ids.elsewhere = await memory('The heron ledger elsewhere', 0.95, { workspace: fx.other });
  // A link that says the free one is contradicted by the one behind the rule: only who reads both may
  // be told so.
  await fx.admin.execute(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    values (${fx.kenso}, least(${ids.free}::uuid, ${ids.ruled}::uuid),
            greatest(${ids.free}::uuid, ${ids.ruled}::uuid), 'contradicts', ${fx.a})`);
  one = createDb(fx.database.appUrl, { max: 1 });
  const unprepared = new URL(fx.database.appUrl);
  unprepared.searchParams.set('prepare', 'false');
  plain = createDb(unprepared.href, { max: 1 });
}, 300_000);
afterAll(async () => {
  try {
    if (one) await closeDb(one);
    if (plain) await closeDb(plain);
  } finally {
    await fx?.close();
  }
});

const A = ['free', 'mine', 'ruled', 'shut'];

it('the connection that prepares nothing prepares nothing, and the other keeps the two statements', async () => {
  await seen(fx.asA, 'first');
  const [kept] = await plain.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_prepared_statements`,
  );
  expect(kept).toEqual({ n: 0 });
  expect(await plans()).toHaveLength(2); // with evidence and without
});

it('a plan kept for a caller who reads everything is filtered for the next caller', async () => {
  // Past the five runs after which Postgres may keep one plan for all.
  for (let run = 0; run < 8; run += 1) expect(await seen(fx.asA, `a ${run}`)).toEqual(A);
  for (let run = 0; run < 3; run += 1) expect(await seen(b, `b ${run}`)).toEqual(['free']);
  for (let run = 0; run < 3; run += 1) {
    expect(await seen(fx.asAInOther, `other ${run}`)).toEqual(['elsewhere']);
  }
  expect(await seen(fx.asA, 'a again')).toEqual(A);
  expect(await seen(b, 'b again')).toEqual(['free']);
  // Who reads both is told of the contradiction, who reads one is not.
  expect((await factors(one, fx.asA, false)).free).toMatchObject({ contradicted: true });
  expect((await factors(one, b, false)).free).toMatchObject({ contradicted: false });
  // Not vacuous: Postgres did keep a plan for all, and ran it.
  for (const { generic_plans } of await plans()) expect(generic_plans).toBeGreaterThan(0);
});

it.each(['force_generic_plan', 'force_custom_plan'])(
  'the same with plan_cache_mode = %s on that connection',
  async (mode) => {
    await one.execute(sql.raw(`set plan_cache_mode = ${mode}`));
    const before = await plans();
    for (let run = 0; run < 3; run += 1) {
      expect(await seen(fx.asA, `${mode} a ${run}`)).toEqual(A);
      expect(await seen(b, `${mode} b ${run}`)).toEqual(['free']);
      expect(await seen(fx.asAInOther, `${mode} other ${run}`)).toEqual(['elsewhere']);
      expect((await factors(one, b, true)).free).toMatchObject({ contradicted: false });
    }
    const after = await plans();
    const grew = (key: 'generic_plans' | 'custom_plans') =>
      after.every((now, i) => now[key] > (before[i]?.[key] ?? 0));
    expect(grew(mode === 'force_generic_plan' ? 'generic_plans' : 'custom_plans')).toBe(true);
  },
);

it('an access change between two runs of the kept plan counts at the next run', async () => {
  await one.execute(sql`set plan_cache_mode = force_generic_plan`);
  expect(await seen(b, 'before')).toEqual(['free']);
  // The rule admits b: its memory shows, and so does the contradiction.
  await fx.admin.execute(
    sql`update access_rules set principal_ids = principal_ids || ${bId}::uuid where id = ${rule}`,
  );
  expect(await seen(b, 'admitted')).toEqual(['free', 'ruled']);
  expect((await factors(one, b, false)).free).toMatchObject({ contradicted: true });
  await fx.admin.execute(
    sql`update access_rules set principal_ids = array_remove(principal_ids, ${bId}::uuid) where id = ${rule}`,
  );
  expect(await seen(b, 'no longer admitted')).toEqual(['free']);
  expect((await factors(one, b, false)).free).toMatchObject({ contradicted: false });
  // A grant on the restricted folder, given and taken back (the kept readable set of #1160 ends).
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    select ${fx.kenso}, id, 'principal', ${bId}, 'view', ${fx.a}
      from nodes where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  expect(await seen(b, 'granted')).toEqual(['free', 'shut']);
  await fx.admin.execute(
    sql`delete from grants where workspace_id = ${fx.kenso} and grantee_id = ${bId}`,
  );
  expect(await seen(b, 'grant taken back')).toEqual(['free']);
  // b leaves the workspace: nothing at all.
  await fx.admin.execute(
    sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${bId}`,
  );
  expect(await seen(b, 'removed')).toEqual([]);
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${bId}, 'editor')`);
  expect(await seen(b, 'back')).toEqual(['free']);
  expect(await seen(fx.asA, 'a at the end')).toEqual(A);
  await one.execute(sql`reset plan_cache_mode`);
});

it('a recall gives each caller the same over the preparing connection as over the other', async () => {
  const recall = async (db: Db, caller: Caller) => {
    const ctx = { ...fx.ctx, db, embed: async () => ({ embedding: basis(0), modelId: MODEL }) };
    const { data } = await search(ctx, caller, { query: 'the heron ledger', mode: 'recall' });
    return data.map((hit) => ({ id: nameOf(`memory:${hit.id}`), score: hit.score }));
  };
  for (let run = 0; run < 7; run += 1) {
    for (const [who, caller] of [
      ['a', fx.asA],
      ['b', b],
      ['other', fx.asAInOther],
    ] as const) {
      const kept = await recall(one, caller);
      expect(kept, `${who} ${run}`).toEqual(await recall(plain, caller));
      const names = kept.map((hit) => hit.id);
      if (who === 'b') expect(names).toEqual(['free']);
      if (who === 'other') expect(names).toEqual(['elsewhere']);
      if (who === 'a') expect(names).toEqual(expect.arrayContaining(['shut', 'mine']));
    }
  }
});

it.each(['loop', 'worker'] as const)(
  'the %s role, which reads a whole workspace: a plan kept for one workspace is filtered for the next',
  async (role) => {
    const url = role === 'loop' ? fx.database.loopUrl : fx.database.workerUrl;
    const off = new URL(url);
    off.searchParams.set('prepare', 'false');
    const [kept, fresh] = [createDb(url, { max: 1 }), createDb(off.href, { max: 1 })];
    const names = async (db: Db, workspace: string, evidence: boolean) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${workspace}, true)`);
        const found = await loadFactors(tx, everyId(), undefined, undefined, evidence);
        return [...found.keys()].map(nameOf).sort();
      });
    try {
      const order = [...Array(8).fill(fx.kenso), fx.other, fx.kenso, fx.other, randomUUID()];
      for (const workspace of order) {
        for (const evidence of [false, true]) {
          const got = await names(kept, workspace, evidence);
          expect(got).toEqual(await names(fresh, workspace, evidence));
          expect(got).toEqual(
            workspace === fx.kenso ? A : workspace === fx.other ? ['elsewhere'] : [],
          );
        }
      }
      const prepared = await kept.execute(sql`
        select name from pg_prepared_statements where statement like '%from memories m%'`);
      expect(prepared).toHaveLength(2);
    } finally {
      await closeDb(kept);
      await closeDb(fresh);
    }
  },
);

it('a policy or a function that a deploy replaces counts at the next run of a kept plan', async () => {
  await one.execute(sql`set plan_cache_mode = force_generic_plan`);
  try {
    for (let run = 0; run < 3; run += 1) expect(await seen(fx.asA, `deploy a ${run}`)).toEqual(A);
    // A policy added, as a migrate step adds one: the kept plan must not go on without it.
    await fx.admin.execute(sql`
      create policy shut_all on memories as restrictive for select to onebrain_app using (false)`);
    try {
      expect(await seen(fx.asA, 'policy added')).toEqual([]);
      expect(await seen(b, 'policy added, b')).toEqual([]);
    } finally {
      await fx.admin.execute(sql`drop policy shut_all on memories`);
    }
    expect(await seen(fx.asA, 'policy dropped')).toEqual(A);
    expect(await seen(b, 'policy dropped, b')).toEqual(['free']);
    // The function that says which keys a caller holds, replaced by one that gives none, and put back.
    const [kept] = await fx.admin.execute<{ def: string }>(
      sql`select pg_get_functiondef('readable_access_keys()'::regprocedure) as def`,
    );
    await fx.admin.execute(sql`
      create or replace function readable_access_keys() returns uuid[]
        language sql stable security definer set search_path = public, pg_temp as $$
        select '{}'::uuid[] $$`);
    try {
      expect(await seen(fx.asA, 'no keys')).toEqual(['free', 'mine', 'shut']);
    } finally {
      await fx.admin.execute(sql.raw(kept?.def as string));
    }
    expect(await seen(fx.asA, 'keys again')).toEqual(A);
  } finally {
    await one.execute(sql`reset plan_cache_mode`);
  }
});
