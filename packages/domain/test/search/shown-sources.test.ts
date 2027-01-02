// DEV-34461: a search looks its candidates up once more by chunks_pkey, the index its two halves have
// just used, and reads the source only of the results it shows. Held to the statements it sends and to
// their plans, never to a time.
//
// Postgres takes chunks_pkey only while it expects several hundred look-ups: for fewer, in a large table,
// it costs the same as chunks_workspace_id_unique, which was made later and then wins. A test cannot hold
// the millions of chunks where 97 ids are too few, so it holds what the choice rests on: the look-ups
// expected, and the index taken for one id, for which 3,000 chunks are a large table too.
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { topicItems } from '../../src/experts/experts.ts';
import { chunkMeta, filters } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import type { SearchInput } from '../../src/types.ts';
import { recordingDb } from '../loop/helpers.ts';
import { basis, type Fixture, setup } from './fixture.ts';

type PlanNode = {
  'Node Type': string;
  'Plan Rows': number;
  Alias?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
};

const MEMORIES = 12;
let fx: Fixture;
/** Each memory's source, by the memory's id. */
const sourceOf = new Map<string, string>();
let asViewer: Caller;

beforeAll(async () => {
  fx = await setup();
  await fx.file('sea/animals.md', 'Seals and otters.');
  // Enough chunks that the planner leaves a scan of the whole table, as on a live one.
  await fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
    select ${fx.kenso}, n.id, '\\x00'::bytea, 'accepted', now(), ${fx.a}, 'crowd-' || i
      from nodes n, generate_series(1, 3000) i where n.workspace_id = ${fx.kenso} and n.path = 'sea'`);
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select m.workspace_id, 'memory', m.id, m.folder_node_id, 0, '\\x00'::bytea, to_tsvector('english', 'crowd')
      from memories m where m.workspace_id = ${fx.kenso}`);
  for (let i = 0; i < MEMORIES; i++) {
    const source = await fx.sourceItem('session', `call-${i}`);
    const id = await fx.memory(`Walrus fact number ${i}`, 'sea', 'accepted', {
      sourceItemId: source,
    });
    sourceOf.set(id, source);
  }
  const [viewer] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`);
  const viewerId = viewer?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${viewerId}, 'viewer')`);
  asViewer = { ...fx.asA, principalId: viewerId, actsAs: viewerId, role: 'viewer' };
  await fx.admin.execute(sql`analyze memories, chunks, nodes, source_items`);
});
afterAll(() => fx?.close());

/** The answer of a search, and what each statement that reads source_items asked for. */
async function searched(input: SearchInput, caller: Caller = fx.asA) {
  const { db, statements } = recordingDb(fx.ctx.db);
  const embed = async () => ({ embedding: basis(9), modelId: 'fake' });
  const { data } = await search({ ...fx.ctx, db, embed }, caller, input);
  const reads = statements.filter((statement) => statement.sql.includes('source_items'));
  return { data, reads: reads.map(({ params }) => params) };
}
/** Moves the source with this ref from a@test's own to the folder sea, which everybody reads. */
async function share(ref: string) {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    update source_items set owner_principal_id = null, folder_node_id =
      (select id from nodes where path = 'sea' and workspace_id = ${fx.kenso})
     where external_ref = ${ref} returning id`);
  return row?.id;
}
const idsIn = (param: unknown) => String(param).slice(1, -1).split(',').sort();

/** The filter of a search that asks for nothing but its words. */
const everything = filters(['file', 'skill', 'memory'], null, null);

describe('what a search reads about its candidates', () => {
  it.each([1, 97])('looks %i up by chunks_pkey, and never reads source_items', async (count) => {
    const ids = await fx.admin.execute<{ id: string }>(sql`select id from chunks limit ${count}`);
    const texts: string[] = [];
    const nodes: PlanNode[] = [];
    const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
    await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      // The page cost a server on SSDs plans with (1.1), and look-ups only: for 500 of them in
      // a table this small, reading all of it and joining by hash is the cheaper plan.
      await tx.execute(sql`select set_config('random_page_cost', '1.1', true),
        set_config('enable_hashjoin', 'off', true), set_config('enable_mergejoin', 'off', true)`);
      const explaining = {
        execute: async (query: SQL) => {
          const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
            sql`explain (format json) ${query}`,
          );
          nodes.push(...(row?.['QUERY PLAN'] ?? []).flatMap((entry) => walk(entry.Plan)));
          texts.push(JSON.stringify(row));
          return [];
        },
      } as unknown as Tx;
      await chunkMeta(
        explaining,
        ids.map(({ id }) => id),
        everything,
      );
    });
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toContain('source_items');
    const expected = nodes.filter((node) => node['Node Type'] === 'Function Scan');
    expect(expected.map((node) => [node.Alias, node['Plan Rows']])).toEqual([['hit', count + 500]]);
    const scans = nodes.filter((node) => node['Relation Name'] === 'chunks');
    expect(scans.map((node) => [node['Index Name'], node['Index Cond']])).toEqual([
      ['chunks_pkey', '(id = hit.id)'],
    ]);
  });

  it('gives each chunk once, also when an id comes twice, and nothing for no id', async () => {
    const [first, second] = await fx.admin.execute<{ id: string }>(
      sql`select id from chunks order by id limit 2`,
    );
    const [a, b] = [first?.id as string, second?.id as string];
    await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      const rows = await chunkMeta(tx, [b, a, b], everything);
      expect(rows.map(({ id }) => id).sort()).toEqual([a, b]);
      expect(await chunkMeta(tx, [], everything)).toEqual([]);
    });
  });

  it('reads the source of the results it shows, and of no other candidate', async () => {
    for (const mode of ['hybrid', 'words'] as const) {
      const { data, reads } = await searched({ query: 'walrus', mode, limit: 3 });
      expect(data).toHaveLength(3);
      expect(reads).toHaveLength(1);
      expect(idsIn(reads[0]?.[0])).toEqual(data.map(({ id }) => sourceOf.get(id)).sort());
      for (const { source } of data) {
        expect(source).toEqual({ kind: 'session', ref: expect.stringMatching(/^call-\d+$/) });
      }
      expect(new Set(data.map(({ source }) => source?.ref)).size).toBe(3);
    }
  });

  it('asks for no source when no result has one, nor for the topic of a who question', async () => {
    const files = await searched({ query: 'otters' });
    expect(files.data.map(({ path }) => path)).toEqual(['sea/animals.md']);
    expect(files.reads).toEqual([]);
    expect(await searched({ query: 'zzzz' })).toEqual({ data: [], reads: [] });
    const { db, statements } = recordingDb(fx.ctx.db);
    const items = await withPrincipal(db, fx.asA, (tx) => topicItems(tx, fx.asA, 'walrus', null));
    expect(items).toHaveLength(MEMORIES);
    expect(statements.filter(({ sql: text }) => text.includes('source_items'))).toEqual([]);
  });

  it('gives a reader of the memory no source they may not read', async () => {
    const open = await share('call-0');
    // The other eleven are private to a@test (the fixture's sourceItem).
    const { data } = await searched({ query: 'walrus', limit: 50 }, asViewer);
    expect(data).toHaveLength(MEMORIES);
    for (const hit of data) {
      expect(hit.source).toEqual(
        sourceOf.get(hit.id) === open ? { kind: 'session', ref: 'call-0' } : null,
      );
    }
  });

  it('reads the source first, then hides the memory its ref names from who may not read it', async () => {
    const hidden = await fx.memory('Only a@test reads this', null, 'accepted');
    const ref = `forget:${hidden}`;
    const id = await fx.memory('Narwhals swim north', 'sea', 'accepted', {
      sourceItemId: await fx.sourceItem('agent_save', ref),
    });
    await share(ref);
    const sources = async (caller: Caller) =>
      (await searched({ query: 'narwhals' }, caller)).data.map((hit) => [hit.id, hit.source]);
    expect(await sources(fx.asA)).toEqual([[id, { kind: 'agent_save', ref }]]);
    expect(await sources(asViewer)).toEqual([[id, { kind: 'agent_save', ref: null }]]);
  });
});
