// DEV-32859: in a large table the words half ranks only the chunks a question's telling stems pick
// (packages/db/sql/400-search-telling-words.sql): one of its rare stems, or its rarest common stems
// together. Every stem still ranks them, a question the pick finds too little for ranks every match
// as before, and who may read what does not change.
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filters, fullText, type Kind } from '../../src/search/query.ts';
import { type Fixture, setup } from './fixture.ts';

const ALL: Kind[] = ['file', 'skill', 'memory'];
/**
 * How many chunks the fixture's 3,400 stand for: a stem that a quarter of them hold is then in 135,000,
 * over telling_query's budget of 40,000, one that 320 of them hold is in 47,000, over that and under
 * its second budget of 80,000, and one that 230 of them hold is in 34,000, under both.
 */
const LARGE = 500_000;

let fx: Fixture;
let asAdmin: Caller;
const ids: Record<string, Set<string>> = {}; // chunk ids by where they were put

const folderId = async (path: string, workspaceId: string) =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${workspaceId} and path = ${path} and deleted_at is null`,
    )
  )[0]?.id as string;

/** `count` accepted memories of `text` in `folder` (null: private to a@test), one chunk each. */
async function memories(
  key: string,
  folder: string | null,
  count: number,
  text: string,
  workspaceId = fx.kenso,
) {
  const node = folder ? await folderId(folder, workspaceId) : null;
  const owner = node ? null : fx.a;
  const rows = await fx.admin.execute<{ id: string }>(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            author_principal_id, dedupe_key)
      select ${workspaceId}, ${node}, ${owner}, decode('00', 'hex'), 'accepted', ${fx.a},
             gen_random_uuid()::text
        from generate_series(1, ${count})
      returning id)
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc, search)
    select ${workspaceId}, 'memory', m.id, ${node}, ${owner}, 0, decode('00', 'hex'),
           to_tsvector('english', ${text})
      from m
    returning id`);
  ids[key] = new Set(rows.map((row) => row.id));
}

/** The rows ANALYZE's estimate gives chunks: what makes a stem's share of them many or few. */
const holds = (chunks: number) =>
  fx.admin.execute(
    sql`update pg_class set reltuples = ${chunks} where oid = 'public.chunks'::regclass`,
  );

beforeAll(async () => {
  fx = await setup();
  const [admin] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'admin@test', 'admin@test') returning id`);
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${admin?.id}, 'admin')`);
  asAdmin = {
    ...fx.asA,
    principalId: admin?.id as string,
    actsAs: admin?.id as string,
    role: 'admin',
  };
  for (const path of ['notes/x.md', 'quiet/x.md', 'vault/x.md']) await fx.file(path, 'start');
  await fx.admin.execute(sql`update nodes set access = 'restricted' where path = 'vault'`);
  await fx.file('notes/x.md', 'start', { caller: fx.asAInOther });

  // Four common words, each in about a third of the chunks, and what few chunks hold besides.
  await memories('client', 'notes', 700, 'client');
  await memories('campaign', 'notes', 700, 'campaign');
  await memories('report', 'notes', 700, 'report');
  await memories('account', 'notes', 700, 'account');
  await memories('all four', 'notes', 60, 'client campaign report account');
  await memories('escrow', 'notes', 60, 'client escrow');
  await memories('escrow alone', 'notes', 5, 'escrow');
  // Said twice, so these three rank above the 60 of 'escrow' for "client escrow". With equal ranks the
  // random ids decide who is among the best 50, and all three missed it about once in 140 runs.
  await memories('escrow, private', null, 3, 'client campaign escrow escrow');
  await memories('escrow, vault', 'vault', 80, 'client campaign report account escrow');
  await memories('clawback', 'notes', 2, 'clawback');
  await memories('ledger', 'notes', 320, 'ledger');
  await memories('quiet', 'quiet', 4, 'client');
  await memories('elsewhere', 'notes', 80, 'client campaign report account escrow', fx.other);
  // An autoanalyze during the tests would put the real number of rows back.
  await fx.admin.execute(sql`alter table chunks set (autovacuum_enabled = false)`);
  await fx.admin.execute(sql`analyze chunks`);
  await holds(LARGE);
});
afterAll(() => fx?.close());

/** The words half as it is, for `caller`. */
const words = (caller: Caller, query: string, folder: string | null = null) =>
  withPrincipal(fx.ctx.db, caller, (tx) =>
    fullText(tx, query, filters(ALL, folder, caller.pathPrefix)),
  );

/** What the words half gave before: the best 50 of every match, whatever stem it holds. */
const before = (caller: Caller, query: string, folder: string | null = null) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const under = folder ? sql`array[${folder}]::text[]` : sql`'{}'::text[]`;
    const rows = await tx.execute<{ id: string }>(sql`
      with q as (select replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery as tsq)
      select c.id from q
      cross join lateral chunks_matching(q.tsq, 500, '{file,skill,memory}', ${under}, '{}', '{}',
                                         '{}', false, null, null, '{}') as hit(id)
      join chunks c on c.id = hit.id
      order by ts_rank(c.search, q.tsq) desc, c.id limit 50`);
    return rows.map((row) => row.id);
  });

/** Where each id was put. */
const placed = (list: string[]) =>
  [...new Set(list.map((id) => Object.keys(ids).find((key) => ids[key]?.has(id)) ?? id))].sort();

/** The question as fullText builds it, and what telling_query narrows it to, as text. */
async function telling(query: string): Promise<string | null> {
  const [row] = await fx.admin.execute<{ pick: string | null }>(sql`
    select telling_query(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery)::text as pick`);
  return row?.pick ?? null;
}
/** Where the chunks lie that the narrowed question matches, of both workspaces and every reader. */
const picked = async (query: string) => {
  const rows = await fx.admin.execute<{ id: string }>(sql`
    select id from chunks
     where search @@ telling_query(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery)`);
  return placed(rows.map((row) => row.id));
};

describe('the telling stems of a question', () => {
  it('are its rare ones, and its rarest common ones together', async () => {
    expect(await picked('the client campaign report account escrow')).toEqual([
      'all four',
      'elsewhere',
      'escrow',
      'escrow alone',
      'escrow, private',
      'escrow, vault',
    ]);
    // One common stem beside a rare one picks nothing: it would pick a third of the table.
    expect(await picked('client escrow')).toEqual([
      'elsewhere',
      'escrow',
      'escrow alone',
      'escrow, private',
      'escrow, vault',
    ]);
  });

  it('of a question of common stems only are those together', async () => {
    expect(await picked('client campaign report account')).toEqual([
      'all four',
      'elsewhere',
      'escrow, vault',
    ]);
  });

  it('are none when there is nothing to narrow', async () => {
    expect(await telling('client')).toBeNull(); // one common stem
    expect(await telling('escrow')).toBeNull(); // one rare stem
    expect(await telling('escrow clawback')).toBeNull(); // rare ones only
    expect(await telling('the of and')).toBeNull(); // no stem
    // A small table, and one ANALYZE has not seen.
    for (const chunks of [3_000, 0, -1]) {
      await holds(chunks);
      expect(await telling('client campaign report account escrow'), `${chunks}`).toBeNull();
    }
    await holds(LARGE);
  });

  it('keep stems that need quoting', async () => {
    const pick = await telling("client campaign o'brien a\\b acme.com/pricing re-order");
    expect(pick).toContain("'brien'");
    expect(pick).toContain("'acme.com/pricing'");
    expect(pick).toContain("'re-ord'");
  });

  it('pick alone: a stem that only ranks lets no chunk in', async () => {
    // "client" is the commonest of the four: the rarer ones pick together, and it only ranks.
    const beside = await fx.admin.execute<{ word: string }>(sql`
      select word from unnest(array['campaign', 'report', 'account']) as word
       where to_tsvector('english', 'client ' || word)
             @@ telling_query('client | campaign | report | account'::tsquery)`);
    expect(beside).toEqual([]);
  });

  it('name a stem twice only where the query needs it', async () => {
    // For each chunk ts_rank sorts every name of a stem again, and the index reads the stem's list
    // again: named two or three times each, they cost a search 20 to 30 ms (DEV-32846).
    const named = async (query: string) =>
      ((await telling(query)) ?? '').match(/'(?:[^']|'')+'/g)?.sort();
    // The rarest rare stem, to tie the stems that do not pick to it.
    expect(await named('client campaign report account escrow')).toEqual([
      "'account'",
      "'campaign'",
      "'client'",
      "'escrow'",
      "'escrow'",
      "'report'",
    ]);
    expect(await named('client escrow')).toEqual(["'client'", "'escrow'", "'escrow'"]);
    // With no rare stem, the common ones that pick together.
    expect(await named('client campaign')).toEqual([
      "'campaign'",
      "'campaign'",
      "'client'",
      "'client'",
    ]);
  });

  it('leave every chunk they pick the score the whole question gives it', async () => {
    // chunks_matching matches and ranks by one query, so the narrowed one must rank as the question
    // does. That is how ts_rank reads a query whose top is |: not documented, so held here.
    for (const query of [
      'client campaign report account escrow',
      'client campaign',
      'client escrow',
    ]) {
      const [row] = await fx.admin.execute<{ chunks: number; other: number }>(sql`
        with q as (select replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery as tsq),
             t as (select tsq, telling_query(tsq) as pick from q)
        select count(*)::int as chunks,
               count(*) filter (where ts_rank(c.search, t.pick) <> ts_rank(c.search, t.tsq))::int as other
          from t join chunks c on c.search @@ t.pick`);
      expect(row?.chunks, query).toBeGreaterThan(100);
      expect(row?.other, query).toBe(0);
    }
  });
});

describe('the words half in a large table', () => {
  it('gives the 50 it gave before when the best hold the telling stems', async () => {
    for (const query of [
      'client campaign report account',
      'client campaign report account escrow',
    ]) {
      for (const caller of [fx.asA, asAdmin]) {
        const now = await words(caller, query);
        expect(now).toHaveLength(50);
        expect(now, query).toEqual(await before(caller, query));
      }
    }
  });

  it('ranks what a rare stem picks by every stem', async () => {
    // Of the chunks with "escrow", those that hold "client" too rank above those that do not.
    const found = await words(fx.asA, 'client escrow');
    expect(found).toHaveLength(50);
    expect(placed(found)).toEqual(['escrow', 'escrow, private']);
  });

  it('lets more chunks in before it ranks every match', async () => {
    // Few hold clawback, and none ledger and client together: with twice the budget ledger tells too.
    const query = 'the clawback client ledger';
    expect(await picked(query)).toEqual(['clawback']);
    const found = await words(fx.asA, query);
    expect(found).toHaveLength(50);
    expect(placed(found)).toEqual(['clawback', 'ledger']);
    expect(placed(await before(fx.asA, query))).toContain('client');
  });

  it('gives the best first, also when only a wider step found it', async () => {
    // The first step finds clawback alone. What says "ledger" three times ranks above it.
    await memories('ledger, often', 'notes', 3, 'ledger ledger ledger');
    const found = await words(fx.asA, 'the clawback client ledger');
    expect(found).toHaveLength(50);
    const order = [found.slice(0, 3), found.slice(3, 5), found.slice(5)].map(placed);
    expect(order).toEqual([['ledger, often'], ['clawback'], ['ledger']]);
  });

  it('ranks every match, as before, when the telling stems find too few', async () => {
    // Two chunks hold "clawback": the other 48 share only the common word.
    const found = await words(fx.asA, 'client clawback');
    expect(found).toHaveLength(50);
    expect(found).toEqual(await before(fx.asA, 'client clawback'));
    // In a folder where nothing holds a telling stem, the chunks with the common one are found.
    expect(placed(await words(fx.asA, 'client campaign report escrow', 'quiet'))).toEqual([
      'quiet',
    ]);
    expect(await words(fx.asA, 'client campaign report escrow', 'quiet')).toHaveLength(4);
  });

  it('gives a caller only what it may read', async () => {
    // The restricted folder's 80 are the best match there is: an admin gets them, a@test never.
    const query = 'client campaign report account escrow';
    expect(placed(await words(asAdmin, query))).toEqual(['escrow, vault']);
    const found = await words(fx.asA, query);
    expect(placed(found)).toEqual(['all four']);
    // Nor another workspace's, nor a@test's private ones for the admin.
    expect(placed(await words(fx.asAInOther, query))).toEqual(['elsewhere']);
    expect(placed(await words(asAdmin, 'client escrow'))).not.toContain('escrow, private');
    // A key's path prefix holds, also where the telling stems find nothing under it.
    const agent: Caller = { ...fx.asA, kind: 'agent', pathPrefix: 'quiet/' };
    expect(placed(await words(agent, query))).toEqual(['quiet']);
  });

  it('picks by how common a stem is in the whole table, read by the caller or not', async () => {
    // a@test may read none of the 4,000 chunks in the vault. They make "escrow" a common stem, so
    // the pick for the same question changes. What a@test finds is still only what it may read.
    const query = 'client escrow';
    const rare = await telling(query);
    await memories('vault, more', 'vault', 4_000, 'escrow');
    await fx.admin.execute(sql`analyze chunks`);
    await holds(LARGE);
    const common = await telling(query);
    expect(common).not.toBe(rare);
    expect(placed(await words(fx.asA, query))).toEqual(['escrow', 'escrow, private']);
  });

  it('picks for a question of hundreds of common stems too', async () => {
    // Multiplied, the shares of 900 stems that a fiftieth of the chunks hold are too small a number
    // for Postgres, which refuses it.
    const long = Array.from({ length: 900 }, (_, i) => `zq${i}x`).join(' ');
    await memories('long', 'notes', 60, long);
    await fx.admin.execute(sql`analyze chunks`);
    await holds(LARGE);
    expect(await telling(long)).not.toBeNull();
    expect(placed(await words(fx.asA, long))).toEqual(['long']);
  });

  it('runs for the API role only, and shows no one how common a stem is', async () => {
    const chunksTelling =
      'chunks_telling(tsquery, integer, text[], text[], text[], text[], text[], boolean, timestamptz, timestamptz, text[], integer)';
    const [row] = await fx.admin.execute(sql`
      select has_function_privilege('onebrain_app', ${chunksTelling}, 'execute') as app,
             has_function_privilege('onebrain_worker', ${chunksTelling}, 'execute') as worker,
             has_function_privilege('onebrain_loop', ${chunksTelling}, 'execute') as loop,
             has_function_privilege('onebrain_app', 'telling_query(tsquery, integer)', 'execute') as stems`);
    expect(row).toEqual({ app: true, worker: false, loop: false, stems: false });
  });
});
