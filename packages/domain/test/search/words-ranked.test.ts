// DEV-16063: the words half ranks inside chunks_matching (packages/db/sql/304-search-words-ranked.sql)
// and gives its best 500, not every chunk that shares a word with the query; the caller's own read
// goes down them in that order and stops at 50 (DEV-34368). Each caller still gets the words hits
// the statement gave before, and no chunk it may not read.
import { randomUUID } from 'node:crypto';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  filters,
  fullText,
  type Kind,
  type MetaFilter,
  stemsHeld,
} from '../../src/search/query.ts';
import type { MemoryKind } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

type PlanNode = {
  'Node Type': string;
  'Function Name'?: string;
  'Function Call'?: string;
  'Relation Name'?: string;
  'CTE Name'?: string;
  'Index Cond'?: string;
  'Sort Key'?: string[];
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
const ALL: Kind[] = ['file', 'skill', 'memory'];
const DAY = 24 * 60 * 60 * 1000;

let fx: Fixture;
let asAdmin: Caller;
const ids: Record<string, Set<string>> = {}; // chunk ids by where they were put

const folderId = async (path: string, workspaceId = fx.kenso) =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${workspaceId} and path = ${path} and deleted_at is null`,
    )
  )[0]?.id as string;

/** What a memory is besides its folder. By default: accepted, no kind, valid from now and still. */
type MemorySeed = {
  word?: string;
  status?: 'accepted' | 'archived';
  kind?: MemoryKind;
  validFrom?: Date;
  validTo?: Date;
};

/**
 * `count` memories in `folder` (null: private to a@test), one chunk each: `seed.word` ("renewal")
 * `times` times.
 */
async function memories(
  key: string,
  folder: string | null,
  count: number,
  times: number,
  workspaceId = fx.kenso,
  seed: MemorySeed = {},
) {
  const node = folder ? await folderId(folder, workspaceId) : null;
  const owner = node ? null : fx.a;
  const rows = await fx.admin.execute<{ id: string }>(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status, kind,
                            valid_from, valid_to, author_principal_id, dedupe_key)
      select ${workspaceId}, ${node}, ${owner}, decode('00', 'hex'), ${seed.status ?? 'accepted'},
             ${seed.kind ?? null}, coalesce(${seed.validFrom?.toISOString() ?? null}::timestamptz, now()),
             ${seed.validTo?.toISOString() ?? null}::timestamptz, ${fx.a}, gen_random_uuid()::text
        from generate_series(1, ${count})
      returning id)
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc, search)
    select ${workspaceId}, 'memory', m.id, ${node}, ${owner}, 0, decode('00', 'hex'),
           to_tsvector('english', repeat(${`${seed.word ?? 'renewal'} `}, ${times}) || 'notes')
      from m
    returning id`);
  ids[key] = new Set(rows.map((row) => row.id));
}

/** A file whose current version has `count` more chunks, each `word` `times` times. */
async function fileChunks(
  key: string,
  path: string,
  count: number,
  times: number,
  word = 'renewal',
) {
  await fx.file(
    path,
    path.endsWith('SKILL.md') ? '---\nname: pricing\ndescription: Prices.\n---\nstart' : 'start',
  );
  const rows = await fx.admin.execute<{ id: string }>(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select fv.workspace_id, 'file_version', fv.id, fv.node_id, o, decode('00', 'hex'),
           to_tsvector('english', repeat(${`${word} `}, ${times}) || 'notes')
      from nodes n join file_versions fv on fv.node_id = n.id and fv.version = n.current_version
      cross join generate_series(1, ${count}) o
     where n.workspace_id = ${fx.kenso} and n.path = ${path} and n.deleted_at is null
    returning id`);
  ids[key] = new Set(rows.map((row) => row.id));
}

beforeAll(async () => {
  fx = await setup();
  // The one-argument chunks_matching as 102-search-words.sql makes it, which 373 drops (DEV-32611).
  await fx.admin.execute(sql`
    create function matching_before(p_query tsquery) returns setof uuid
    language sql stable security definer set search_path = public, pg_temp
    rows 1000 as $$
      select c.id from chunks c
       where c.workspace_id = app_workspace_id() and c.search @@ p_query
    $$`);
  await fx.admin.execute(sql`grant execute on function matching_before(tsquery) to onebrain_app`);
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

  for (const path of ['clients/open/x.md', 'clients/acme/x.md', 'vault/x.md']) {
    await fx.file(path, 'start');
  }
  await fx.admin.execute(sql`update nodes set access = 'restricted' where path = 'vault'`);
  // From the best ranked down: a file a@test was granted in a skill a@test cannot read, a@test's
  // own, the restricted folder a@test cannot read, a skill, two files (one tagged), clients/open's
  // memories, then clients/acme's.
  await fileChunks('granted', 'skills/secret/notes.md', 10, 8);
  await fx.admin.execute(
    sql`update nodes set kind = 'skill', access = 'restricted' where path = 'skills/secret'`,
  );
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${await folderId('skills/secret/notes.md')}, 'principal', ${fx.a}, 'view')`);
  await memories('private', null, 5, 7);
  await memories('vault', 'vault', 600, 6);
  await fileChunks('skill', 'skills/pricing/SKILL.md', 600, 5);
  await fx.admin.execute(sql`update nodes set kind = 'skill' where path = 'skills/pricing'`);
  await fileChunks('file', 'handbook/renewals.md', 100, 3);
  await fileChunks('tagged', 'handbook/tagged.md', 60, 2);
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, tags, sensitivity, updated_by)
    select id, workspace_id, '{pricing}', 'internal', ${fx.a}
      from nodes where workspace_id = ${fx.kenso} and path = 'handbook/tagged.md'`);
  await memories('open', 'clients/open', 1500, 2);
  await memories('acme', 'clients/acme', 60, 1);
  await fx.file('notes/x.md', 'start', { caller: fx.asAInOther });
  await memories('elsewhere', 'notes', 50, 9, fx.other);

  // "contract", from the best ranked down: 600 each of what only the memory or the file version
  // drops (archived, expired, an older version, the wrong kind, too long ago), then a restricted
  // folder's decisions, then 60 decisions and 60 procedures. Cut at 500 before those checks, the
  // questions below would get nothing.
  const decision = { word: 'contract', kind: 'decision' } as const;
  await memories('archived', 'clients/open', 600, 12, fx.kenso, {
    ...decision,
    status: 'archived',
  });
  await memories('expired', 'clients/open', 600, 11, fx.kenso, {
    ...decision,
    validFrom: new Date(Date.now() - 2 * DAY),
    validTo: new Date(Date.now() - DAY),
  });
  await fileChunks('old version', 'contracts/terms.md', 600, 10, 'contract');
  await fx.file('contracts/terms.md', 'next'); // the 600 are now an older version's
  await memories('facts', 'clients/open', 600, 9, fx.kenso, { word: 'contract', kind: 'fact' });
  await memories('long ago', 'clients/open', 600, 8, fx.kenso, {
    ...decision,
    validFrom: new Date('2020-01-01T00:00:00Z'),
  });
  await memories('vault decisions', 'vault', 600, 5, fx.kenso, decision);
  await memories('decisions', 'clients/open', 60, 3, fx.kenso, decision);
  await memories('procedures', 'clients/open', 60, 2, fx.kenso, {
    word: 'contract',
    kind: 'procedure',
  });
  await fx.admin.execute(sql`analyze`);
});
afterAll(() => fx?.close());

type Case = {
  query?: string;
  kinds?: Kind[];
  folder?: string;
  meta?: MetaFilter;
  scope?: string[];
  includeArchived?: boolean;
  from?: Date;
  to?: Date;
  memoryKinds?: MemoryKind[];
};
const whereOf = (caller: Caller, c: Case) =>
  filters(c.kinds ?? ALL, c.folder ?? null, caller.pathPrefix, c.meta ?? {}, {
    ...(c.scope ? { scope: c.scope } : {}),
    ...(c.includeArchived ? { includeArchived: true } : {}),
    ...(c.from ? { from: c.from } : {}),
    ...(c.to ? { to: c.to } : {}),
    ...(c.memoryKinds ? { memoryKinds: c.memoryKinds } : {}),
  });

/** The words half as it is. */
const words = (caller: Caller, c: Case = {}) =>
  withPrincipal(fx.ctx.db, caller, (tx) => fullText(tx, c.query ?? 'renewal', whereOf(caller, c)));

/**
 * The statement before DEV-16063, word for word: every match the one-argument chunks_matching
 * gave (matching_before), joined back and ranked as the caller, best 50. What the words half gave
 * each caller before.
 */
const before = (caller: Caller, c: Case = {}) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const where = whereOf(caller, c);
    const rows = await tx.execute<{ id: string }>(sql`
      with q as (select replace(plainto_tsquery('english', ${c.query ?? 'renewal'})::text, ' & ', ' | ')::tsquery as tsq)
      select c.id from q
      cross join lateral matching_before(q.tsq) as hit(id)
      join chunks c on c.id = hit.id
        left join nodes n on n.id = c.node_id
        left join file_versions fv
          on c.owner_kind = 'file_version' and fv.id = c.owner_id and fv.workspace_id = c.workspace_id
        left join memories m
          on c.owner_kind = 'memory' and m.id = c.owner_id and m.workspace_id = c.workspace_id
      where c.search @@ q.tsq and ${where}
      order by ts_rank(c.search, q.tsq) desc, c.id
      limit 50`);
    return rows.map((row) => row.id);
  });

/** Where each id was put. */
const placed = (list: string[]) =>
  [...new Set(list.map((id) => Object.keys(ids).find((key) => ids[key]?.has(id)) ?? id))].sort();

describe('the words half', () => {
  /**
   * fullText's own statement for "renewal" under explain analyze, as a@test. With hash and merge
   * joins off it looks chunks up by id, as in a large table: one this small it would read whole.
   */
  const explained = async (): Promise<PlanNode[]> => {
    const plans: PlanNode[] = [];
    await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      await tx.execute(sql`select set_config('enable_hashjoin', 'off', true),
                                  set_config('enable_mergejoin', 'off', true)`);
      const explaining = {
        execute: async (query: SQL) => {
          const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
            sql`explain (analyze, verbose, format json) ${query}`,
          );
          plans.push(...(row?.['QUERY PLAN'] ?? []).map((entry) => entry.Plan));
          return [];
        },
      } as unknown as Tx;
      await fullText(explaining, 'renewal', filters(ALL, null, null));
    });
    return plans.flatMap(walk);
  };
  /** What chunks_telling gives a@test for "renewal" with no filter: its best 500 or `most`, best first. */
  const given = (most = 500) =>
    withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        select id from chunks_telling('renew'::tsquery, ${most}, '{file,skill,memory}', '{}', '{}', '{}',
                                      '{}', false, null, null, '{}', 50) with ordinality as hit(id, nth)
         order by nth`);
      return rows.map((row) => row.id);
    });

  it('reads back only the 50 it gives, of the thousands of chunks that share the word', async () => {
    const plan = await explained();
    // chunks_telling (400-search-telling-words.sql) calls chunks_matching. It is asked for twice the 50
    // and gives them ranked: the read of chunks stops at the 50th and sorts nothing.
    const calls = plan.filter((node) => node['Function Name'] === 'chunks_telling');
    expect(calls.map((node) => node['Function Call'])).toEqual([
      expect.stringMatching(/^chunks_telling\([^,]*, 100, /),
    ]);
    const read = plan
      .filter((node) => node['Relation Name'] === 'chunks')
      .map((node) => (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0));
    expect(read).toEqual([50]);
    expect(plan.flatMap((node) => node['Sort Key'] ?? [])).toEqual([]);
  });

  it('leaves out a hit its own read drops, and gives the next one in its place', async () => {
    const hits = await given();
    expect(hits).toHaveLength(500);
    const gone = [hits[0], hits[7], hits[49], hits[50]] as string[];
    const rest = hits.filter((id) => !gone.includes(id)).slice(0, 50);
    const list = sql.raw(`('${gone.join("', '")}')`);

    // The filter refuses them and the function, which gets it as values, does not know.
    const where = filters(ALL, null, null);
    const { values, counted } = where;
    const narrower = Object.assign(sql`${where} and c.id not in ${list}`, { values, counted });
    expect(
      await withPrincipal(fx.ctx.db, fx.asA, (tx) => fullText(tx, 'renewal', narrower)),
    ).toEqual(rest);

    // Row-level security refuses them: a policy narrowed without the function.
    await fx.admin.execute(sql`
      create policy narrowed on chunks as restrictive for select to onebrain_app using (id not in ${list})`);
    try {
      expect(await words(fx.asA)).toEqual(rest);
    } finally {
      await fx.admin.execute(sql`drop policy narrowed on chunks`);
    }
    expect(await words(fx.asA)).toEqual(hits.slice(0, 50));
  });

  it("keeps the function's order", async () => {
    const hits = await given(100); // as many as fullText asks for
    expect(hits).toHaveLength(100);
    // The same function, worst first, found before the real one by this transaction only.
    await fx.admin.execute(sql`create schema backwards`);
    await fx.admin.execute(sql`
      create function backwards.chunks_telling(
        tsquery, integer, text[], text[], text[], text[], text[], boolean, timestamptz, timestamptz,
        text[], integer) returns setof uuid language sql stable rows 500 as $$
        select id from public.chunks_telling($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
                       with ordinality as hit(id, nth) order by nth desc $$`);
    await fx.admin.execute(sql`grant usage on schema backwards to onebrain_app`);
    const backwards = await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      await tx.execute(sql`set local search_path = backwards, public`);
      // Merge joins sort by ids at every step: without an order of its own the query loses this one.
      await tx.execute(sql`select set_config('enable_nestloop', 'off', true),
                                  set_config('enable_hashjoin', 'off', true)`);
      return fullText(tx, 'renewal', filters(ALL, null, null));
    });
    expect(backwards).toEqual(hits.reverse().slice(0, 50));
  });

  it.each<[string, () => Caller, Case, string[]]>([
    ['everything', () => fx.asA, {}, ['granted', 'private', 'skill']],
    // To a@test the granted file is a file: search reads its skill as a@test, who cannot.
    ['files', () => fx.asA, { kinds: ['file'] }, ['file', 'granted']],
    ['skills', () => fx.asA, { kinds: ['skill'] }, ['skill']],
    ['memories', () => fx.asA, { kinds: ['memory'] }, ['open', 'private']],
    [
      'files and memories',
      () => fx.asA,
      { kinds: ['file', 'memory'] },
      ['file', 'granted', 'private'],
    ],
    ['a folder', () => fx.asA, { folder: 'clients/acme' }, ['acme']],
    // A scope keeps a memory with no folder (task 194, F19); a folder and a prefix do not.
    ['a scope', () => fx.asA, { scope: ['clients/acme', 'vault'] }, ['acme', 'private']],
    [
      "a key's path prefix",
      () => ({ ...fx.asA, kind: 'agent', pathPrefix: 'clients/acme/' }),
      {},
      ['acme'],
    ],
    ['tags', () => fx.asA, { meta: { tags: ['pricing'] } }, ['tagged']],
    ['a sensitivity', () => fx.asA, { meta: { sensitivity: ['internal'] } }, ['tagged']],
    // Decided by the memory, not by the chunk or its node: applied after the cut, on the 500.
    ['a memory kind', () => fx.asA, { memoryKinds: ['decision'] }, ['granted', 'skill']],
    ['an admin', () => asAdmin, {}, ['granted', 'vault']],
    ['an admin, files', () => asAdmin, { kinds: ['file'] }, ['file']],
    ['an admin, skills', () => asAdmin, { kinds: ['skill'] }, ['granted', 'skill']],
  ])('gives the 50 it gave before: %s', async (_name, caller, c, where) => {
    const now = await words(caller(), c);
    expect(now).toEqual(await before(caller(), c));
    expect(now).toHaveLength(50);
    expect(placed(now)).toEqual(where);
  });

  // Decided by the memory or the file version, not by the chunk or its node: chunks_matching applies
  // them before its cut too, or the 600 better chunks of a kind that fails them fill its 500.
  const lastMonth = () => ({
    from: new Date(Date.now() - 30 * DAY),
    to: new Date(Date.now() + DAY),
  });
  const lastWeek = () => ({ from: new Date(Date.now() - 7 * DAY), to: new Date(Date.now() + DAY) });
  it.each<[string, () => Caller, Case, string[]]>([
    // "What did we decide": archived, expired, an older version and facts rank first.
    ['a decision', () => fx.asA, { memoryKinds: ['decision'] }, ['long ago']],
    [
      'a decision in a time range',
      () => fx.asA,
      { memoryKinds: ['decision'], ...lastMonth() },
      ['decisions'],
    ],
    // The admin may read the restricted folder's decisions, which rank above a@test's.
    [
      'a decision in a time range, an admin',
      () => asAdmin,
      { memoryKinds: ['decision'], ...lastMonth() },
      ['vault decisions'],
    ],
    // "How do we", memories only.
    [
      'memories, procedures',
      () => fx.asA,
      { kinds: ['memory'], memoryKinds: ['procedure'] },
      ['procedures'],
    ],
    // "Last week", memories only: the facts are the best that are recent, live and not archived.
    ['memories in a time range', () => fx.asA, { kinds: ['memory'], ...lastWeek() }, ['facts']],
    [
      'memories in a time range, an admin',
      () => asAdmin,
      { kinds: ['memory'], ...lastWeek() },
      ['facts'],
    ],
    ['archived ones asked for', () => fx.asA, { includeArchived: true }, ['archived']],
  ])(
    'gives the 50 main gives, past what the memory or file drops: %s',
    async (_name, caller, c, where) => {
      const now = await words(caller(), { query: 'contract', ...c });
      expect(now).toEqual(await before(caller(), { query: 'contract', ...c }));
      expect(now).toHaveLength(50);
      expect(placed(now)).toEqual(where);
    },
  );

  it('gives a caller the best of what it may read, however many better chunks it may not', async () => {
    // 615 chunks rank above the skill: the granted file's 10, a@test's 5 and the restricted
    // folder's 600. Cut at 500 before access, a@test would get 15 and nothing else.
    const found = await words(fx.asA);
    expect(placed(found)).toEqual(['granted', 'private', 'skill']);
    for (const id of found) expect(ids.vault?.has(id)).toBe(false);
  });
});

describe('chunks_matching with a limit', () => {
  /** chunks_matching's arguments after the kinds, filtering nothing. */
  const OPEN = sql.raw(`'{}', '{}', '{}', '{}', false, null, null, '{}'`);

  /** Every id the function gives `caller` for "renewal", cut at 100,000, with no filter. */
  const matching = (caller: Caller) =>
    withPrincipal(fx.ctx.db, caller, async (tx) =>
      placed(
        (
          await tx.execute<{ id: string }>(sql`
            select id from chunks_matching('renew'::tsquery, 100000, '{file,skill,memory}', ${OPEN}) as hit(id)`)
        ).map((row) => row.id),
      ),
    );

  it('gives only what the caller may read, in the current workspace', async () => {
    expect(await matching(fx.asA)).toEqual([
      'acme',
      'file',
      'granted',
      'open',
      'private',
      'skill',
      'tagged',
    ]);
    expect(await matching(asAdmin)).toEqual([
      'acme',
      'file',
      'granted',
      'open',
      'skill',
      'tagged',
      'vault',
    ]);
    expect(await matching(fx.asAInOther)).toEqual(['elsewhere']);
    // Not a member: nothing, not even a@test's memories it cannot see.
    const out = randomUUID();
    await fx.admin.execute(sql`
      insert into principals (id, kind, display_name, email) values (${out}, 'user', 'out', 'out@test')`);
    expect(await matching({ ...fx.asA, principalId: out, actsAs: out, role: 'viewer' })).toEqual(
      [],
    );
  });

  it('counts a memory chunk only when the caller may also read its memory', async () => {
    // A chunk in a folder a@test reads, of a memory in the restricted one: memories_app drops it
    // from the caller's own join, so the function leaves it out before its cut too.
    const [chunk] = await fx.admin.execute<{ id: string }>(sql`
      with m as (
        insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
        values (${fx.kenso}, ${await folderId('vault')}, decode('00', 'hex'), 'accepted', ${fx.a},
                gen_random_uuid()::text)
        returning id)
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${fx.kenso}, 'memory', m.id, ${await folderId('clients/open')}, 0, decode('00', 'hex'),
             to_tsvector('english', 'mismatched')
        from m
      returning id`);
    const hits = (caller: Caller) =>
      withPrincipal(fx.ctx.db, caller, async (tx) =>
        (
          await tx.execute<{ id: string }>(sql`
            select id from chunks_matching('mismatch'::tsquery, 10, '{memory}', ${OPEN}) as hit(id)`)
        ).map((row) => row.id),
      );
    expect(await hits(fx.asA)).toEqual([]);
    expect(await hits(asAdmin)).toEqual([chunk?.id]);
  });

  it('gives the best first, cut at the limit', async () => {
    const best = await withPrincipal(fx.ctx.db, asAdmin, async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
          select id from chunks_matching('renew'::tsquery, 3, '{file,skill,memory}', ${OPEN}) as hit(id)`)
      ).map((row) => row.id),
    );
    expect(best).toHaveLength(3);
    expect(placed(best)).toEqual(['granted']);
  });

  /**
   * The plan of the function's body for `caller` and "renewal", all kinds, cut at 500; with `run`,
   * what running it counted. The function runs as its owner and plans its body once for unknown
   * parameters, so the body is planned that way here: generic, as onebrain_owner, with a caller's
   * settings. With sequential and bitmap scans off, a lookup by id takes the index at any table size.
   */
  const bodyPlan = async (caller: Caller, run = false): Promise<PlanNode> => {
    const [fn] = await fx.admin.execute<{ src: string }>(sql`
      select prosrc as src from pg_proc where proname = 'chunks_matching' and pronargs = 11`);
    const names = [
      'p_query',
      'p_limit',
      'p_kinds',
      'p_under',
      'p_scope',
      'p_tags',
      'p_sensitivity',
      'p_archived',
      'p_from',
      'p_to',
      'p_memory_kinds',
    ];
    const body = names.reduce(
      (src, name, i) => src.replace(new RegExp(`\\b${name}\\b`, 'g'), `$${i + 1}`),
      fn?.src ?? '',
    );
    return fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${caller.workspaceId}, true),
                                  set_config('app.acts_as', ${caller.actsAs}, true),
                                  set_config('app.principal_id', ${caller.principalId}, true),
                                  set_config('plan_cache_mode', 'force_generic_plan', true),
                                  set_config('enable_seqscan', 'off', true),
                                  set_config('enable_bitmapscan', 'off', true)`);
      await tx.execute(sql`set local role onebrain_owner`);
      await tx.execute(
        sql.raw(`prepare words_ranked_body(tsquery, integer, text[], text[], text[], text[],
                   text[], boolean, timestamptz, timestamptz, text[]) as ${body}`),
      );
      try {
        const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(sql`
          explain (${sql.raw(run ? 'analyze, ' : '')}format json)
            execute words_ranked_body('renew', 500, '{file,skill,memory}', '{}', '{}', '{}', '{}',
                                      false, null, null, '{}')`);
        return row?.['QUERY PLAN'][0]?.Plan as PlanNode;
      } finally {
        await tx.execute(sql`deallocate words_ranked_body`);
      }
    });
  };

  it('ranks before it reads a memory or a file version, then looks each up by its id', async () => {
    // Joined to every memory before the ranking, the function took seconds for a broad question in
    // a large workspace, where most memories match; looked up by id in rank order until 500 pass, it
    // reads about 600.
    const plan = await bodyPlan(fx.asA);
    const ranking = walk(plan).filter((node) =>
      node['Sort Key']?.some((key) => key.includes('ts_rank')),
    );
    expect(ranking).toHaveLength(1);
    const owners = (nodes: PlanNode[]) =>
      nodes.filter((node) => ['memories', 'file_versions'].includes(node['Relation Name'] ?? ''));
    expect(owners(walk(ranking[0] as PlanNode)), 'nothing under the ranking reads them').toEqual(
      [],
    );
    expect(owners(walk(plan)).map((node) => node['Relation Name'])).toContain('file_versions');
    // A workspace's few file versions may be hashed once; its memories are looked up one by one.
    const memories = walk(plan).filter((node) => node['Relation Name'] === 'memories');
    expect(memories).toHaveLength(1);
    expect(memories[0]?.['Node Type']).toMatch(/^Index (Only )?Scan$/);
    expect(memories[0]?.['Index Cond'], 'looked up by the ranked chunk owner').toMatch(
      /id = r\.owner_id/,
    );
  });

  it('reads the list of what the caller may read once for each check, not for each file chunk', async () => {
    // DEV-16936: an admin's list holds every node of the workspace, and the check on a file chunk's
    // version read it again for every file chunk among the best 500.
    const plan = await bodyPlan(fx.asA, true);
    const versions = walk(plan).filter((node) => node['Relation Name'] === 'file_versions');
    const looked = Math.max(...versions.map((node) => node['Actual Loops'] ?? 0));
    expect(looked, 'the file chunks among the best 500').toBeGreaterThan(400);
    const reads = walk(plan).filter((node) => node['CTE Name'] === 'readable');
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read['Actual Loops'] ?? 0).toBeLessThanOrEqual(1);
  });

  it('counts a file chunk only when the caller may also read the file its version is of', async () => {
    // A chunk that names a file a@test reads, of a version of a file in the restricted folder:
    // file_versions_app drops it from the caller's own join, so the function leaves it out before
    // its cut too. Both files are at version 1, so nothing but access tells the two apart.
    const [chunk] = await fx.admin.execute<{ id: string }>(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select fv.workspace_id, 'file_version', fv.id, ${await folderId('clients/open/x.md')}, 900,
             decode('00', 'hex'), to_tsvector('english', 'misfiled')
        from file_versions fv
       where fv.node_id = ${await folderId('vault/x.md')} and fv.version = 1
      returning id`);
    const hits = (caller: Caller) =>
      withPrincipal(fx.ctx.db, caller, async (tx) =>
        (
          await tx.execute<{ id: string }>(sql`
            select id from chunks_matching('misfil'::tsquery, 10, '{file}', ${OPEN}) as hit(id)`)
        ).map((row) => row.id),
      );
    expect(await hits(fx.asA)).toEqual([]);
    expect(await hits(asAdmin)).toEqual([chunk?.id]);
  });

  it('runs only with a workspace set, and only for the API role', async () => {
    const failure = await fx.ctx.db
      .transaction((tx) =>
        tx.execute(sql`
          select id from chunks_matching('renew'::tsquery, 10, '{memory}', ${OPEN}) as hit(id)`),
      )
      .then(
        () => null,
        (error: { cause?: Error }) => error.cause?.message,
      );
    expect(failure).toContain('app.workspace_id is not set');
    const fn =
      'chunks_matching(tsquery, integer, text[], text[], text[], text[], text[], boolean, timestamptz, timestamptz, text[])';
    const [row] = await fx.admin.execute(sql`
      select has_function_privilege('onebrain_app', ${fn}, 'execute') as app,
             has_function_privilege('onebrain_worker', ${fn}, 'execute') as worker,
             has_function_privilege('onebrain_loop', ${fn}, 'execute') as loop`);
    expect(row).toEqual({ app: true, worker: false, loop: false });
  });
});

// DEV-32630: how rare a prompt's words are, for recall while the embedder is down.
describe('stems_held (packages/db/sql/365-recall-stem-counts.sql)', () => {
  const held = (caller: Caller, stems: string[], limit: number, c: Case = {}) =>
    withPrincipal(fx.ctx.db, caller, async (tx) =>
      Object.fromEntries(
        await stemsHeld(tx, stems, limit, whereOf(caller, { kinds: ['memory'], ...c })),
      ),
    );

  it('counts the live memories the caller may read, and no other', async () => {
    for (const caller of [fx.asA, asAdmin]) {
      const visible = async (stem: string) =>
        withPrincipal(fx.ctx.db, caller, async (tx) => {
          const [row] = await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from chunks c join memories m on m.id = c.owner_id
             where c.owner_kind = 'memory' and c.search @@ ${stem}::tsquery
               and m.status in ('unreviewed', 'accepted')
               and (m.valid_to is null or m.valid_to > now())`);
          return row?.n;
        });
      const counts = await held(caller, ['renew', 'contract', 'zebra'], 100_000);
      expect(counts).toEqual({
        renew: await visible('renew'),
        contract: await visible('contract'),
        zebra: 0,
      });
    }
    // The restricted folder's 600, and a's own 5: each only in the count of who may read them.
    const mine = await held(fx.asA, ['renew'], 100_000);
    const theirs = await held(asAdmin, ['renew'], 100_000);
    expect((theirs.renew as number) - (mine.renew as number)).toBe(600 - 5);
  });

  it("stops at the limit, and stays under a key's path prefix", async () => {
    expect(await held(fx.asA, ['renew', 'contract'], 51)).toEqual({ renew: 51, contract: 51 });
    const key = { ...fx.asA, pathPrefix: 'clients/acme' };
    expect(await held(key, ['renew', 'contract'], 100_000)).toEqual({ renew: 60, contract: 0 });
  });

  it('takes any stem as text, a quote or a backslash in it too', async () => {
    const odd = ["o'neil", 'a\\b', 'renew | contract'];
    expect(await held(fx.asA, odd, 51)).toEqual(Object.fromEntries(odd.map((s) => [s, 0])));
  });
});
