// DEV-32897: the verifier reads a place's trusted memories (tier 1 to 3) whole while there are at
// most 5,000, through their own index (packages/db/sql/366-memories-trusted-place.sql). Above that it
// asks for the nearest, and the planner walks the vector index or reads the folder, never their index.
import type { Caller, Db, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remember } from '../../src/memories/remember.ts';
import { verifyMemory } from '../../src/verify/memory.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

const TRUSTED_INDEX = 'memories_trusted_place_idx';
const VECTOR_INDEX = 'chunk_embeddings_embedding_hnsw_idx';
const EXACT_MAX = 5_000;
const PUSHED = ['enable_seqscan', 'enable_bitmapscan', 'enable_sort'];

type Watch = { off?: string[]; cut?: boolean };
type PlanNode = { 'Index Name'?: string; Plans?: PlanNode[] };
const indexesOf = (node: PlanNode): string[] => [
  ...(node['Index Name'] ? [node['Index Name']] : []),
  ...(node.Plans ?? []).flatMap(indexesOf),
];

const dialect = new PgDialect();
const TRUSTED_READ = /m\.source_tier between 1 and 3|coalesce\(m\.source_tier, 4\) <= 3/;
const set = (name: string, value: string) => sql`select set_config(${name}, ${value}, true)`;

/**
 * `db` that notes the indexes each read of trusted memories uses, as the planner chooses them by
 * itself, but for the methods in `off`. With `cut` the read then runs pushed toward the vector index,
 * whose walk ends at its first 40 vectors, as it ends at the 20,000th in a large workspace: a
 * statement that can walk misses what lies further.
 */
function watching(db: Db, { off = [], cut = false }: Watch): { db: Db; reads: string[][] } {
  const reads: string[][] = [];
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return async (query: SQL) => {
          if (!TRUSTED_READ.test(dialect.sqlToQuery(query).sql)) return target.execute(query);
          for (const name of off) await target.execute(set(name, 'off'));
          const [row] = await target.execute<{ 'QUERY PLAN': unknown }>(
            sql`explain (format json) ${query}`,
          );
          const raw = row?.['QUERY PLAN'];
          const plans = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
          reads.push(plans.flatMap((entry) => indexesOf(entry.Plan)));
          if (!cut) return target.execute(query);
          for (const name of PUSHED) await target.execute(set(name, 'off'));
          await target.execute(set('hnsw.iterative_scan', 'off'));
          const rows = await target.execute(query);
          for (const name of PUSHED) await target.execute(set(name, 'on'));
          await target.execute(set('hnsw.iterative_scan', 'relaxed_order')); // as nearest sets it
          return rows;
        };
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction((tx) => fn(wrap(tx)), config);
    },
  });
  return { db: wrapped, reads };
}

let fx: LoopFixture;
let asAgent: Caller;
let axis = 10;
/** Each test takes its own axes, so no two tests' vectors meet. */
const nextAxis = () => (axis += 3);

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  asAgent = testCaller({
    principalId: id,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
  });
});
afterAll(() => fx?.close());

/** A folder of its own under clients. */
async function folder(name: string): Promise<string> {
  const { id } = await fx.one<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    select workspace_id, id, 'folder', ${name}, ${`clients/${name}`}, array[id], ${fx.adminId},
           'workspace', 'open', 'inherit'
    from nodes where workspace_id = ${fx.kenso} and path = 'clients'
    returning id`);
  return id;
}
/** An agent's save, private to a@test with no `path`; the fake embedder gives its text `vector`. */
async function save(text: string, vector: number[], path?: string): Promise<string> {
  fx.vectors.set(text, vector);
  const { memory } = await remember(fx.ctx, asAgent, { text, ...(path ? { folder: path } : {}) });
  return memory.id;
}
/** A memory of `folderId` (null: private to `owner`, else a@test) at `tier`, indexed at `vector` if any. */
async function memoryAt(
  text: string,
  folderId: string | null,
  tier: number | null,
  vector: number[] | null,
  owner?: string,
): Promise<string> {
  const id = await addMemory(fx, text, { folderId, owner });
  await fx.admin.execute(sql`update memories set source_tier = ${tier} where id = ${id}`);
  if (vector) await fx.index({ kind: 'memory', id }, vector);
  return id;
}
/**
 * `count` memories of `folderId` at `tier`, straight into the tables. With `near` each has a vector
 * of its own close to that axis (equal ones would be few elements of the index), else a null one.
 */
async function crowd(folderId: string, tier: number, count: number, near?: number) {
  const vectors = Array.from({ length: count }, (_, i) =>
    near === undefined ? null : `[${axisVector(near, 0.1 + i / 2_000).join(',')}]`,
  );
  await fx.sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            kind, source_tier, targeted_at)
      select ${fx.kenso}, ${folderId}, decode('00', 'hex'), ${fx.adminId},
             ${`crowd-${folderId}-${tier}-`} || i, 'fact', ${tier}::int, now()
      from generate_series(1, ${count}::int) as i
      returning id
    ), v as (
      select m.id, v.embedding from (select id, row_number() over () as i from m) m
      join unnest(${vectors}::text[]) with ordinality as v (embedding, i) using (i)
    ), c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${fx.kenso}, 'memory', v.id, ${folderId}, 0, decode('00', 'hex'), ''::tsvector from v
      returning id, owner_id
    )
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select ${fx.kenso}, c.id, ${folderId}, 'fake', v.embedding::halfvec(1024)
    from c join v on v.id = c.owner_id`;
  await fx.sql`analyze memories, chunks, chunk_embeddings`;
}
/** Checks the memory: the passages the model was sent, nearest first, and each trusted read's indexes. */
async function check(
  id: string,
  watch: Watch = {},
): Promise<{ quotes: string[]; reads: string[][] }> {
  const { db, reads } = watching(fx.deps.db, watch);
  const before = fx.provider.calls.length;
  fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'Said so.' } }]);
  await verifyMemory({ ...fx.deps, db }, { workspaceId: fx.kenso, memoryId: id });
  // With no passage there is no call.
  const sent = String(fx.provider.calls[before]?.messages[0]?.content ?? '');
  return { quotes: [...sent.matchAll(/<quote>([^<]*)<\/quote>/g)].map((m) => m[1] ?? ''), reads };
}

describe("the verifier's trusted memories", () => {
  it('have an index, built as 366-memories-trusted-place.sql states it', async () => {
    // onebrain_deploy.index skips a name that exists, so a build by hand must state it exactly so.
    const [index] = await fx.sql`
      select pg_get_indexdef(to_regclass('memories_trusted_place_idx')) as def`;
    expect(index?.def).toBe(
      "CREATE INDEX memories_trusted_place_idx ON public.memories USING btree (workspace_id, folder_node_id, owner_principal_id) WHERE ((COALESCE(source_tier, 4) <= 3) AND (status = ANY (ARRAY['unreviewed'::text, 'accepted'::text])) AND (valid_to IS NULL))",
    );
  });

  it.each(['a folder', 'a private place'])(
    'are the five nearest live ones of exactly the place: %s',
    async (kind) => {
      const a = nextAxis();
      const shared = kind === 'a folder';
      const name = `exact-${a}`;
      const place = shared ? await folder(name) : null;
      const near = (text: string, tier: number | null, tilt: number) =>
        memoryAt(`${text} (${a})`, place, tier, axisVector(a, tilt));
      // Saved farthest first, so neither the order they were saved in nor the sixth passes for it.
      for (const [tier, tilt] of [
        [3, 0.7],
        [2, 0.6],
        [1, 0.5],
        [3, 0.4],
        [2, 0.3],
        [1, 0.2],
      ] as const)
        await near(`Trusted at ${tilt}`, tier, tilt);
      await near('Over the distance', 1, 2);
      await near('An agent said', 4, 0.1);
      await near('Has no tier yet', null, 0.1);
      const retired = await near('Was retired', 2, 0.1);
      await fx.admin.execute(sql`update memories set status = 'retired' where id = ${retired}`);
      const ended = await near('Is over', 2, 0.1);
      await fx.admin.execute(sql`update memories set valid_to = now() where id = ${ended}`);
      await memoryAt(`Has no vector (${a})`, place, 1, null);
      await memoryAt(`In a shared folder (${a})`, fx.folderId, 1, axisVector(a, 0.1));
      await memoryAt(`Private to b (${a})`, null, 1, axisVector(a, 0.1), fx.b);
      if (shared) await memoryAt(`Private to a (${a})`, null, 1, axisVector(a, 0.1));
      // The checked memory is a trusted one of the place itself, and never its own evidence.
      const id = await save(
        `The claim itself (${a})`,
        axisVector(a),
        shared ? `clients/${name}` : undefined,
      );
      await fx.admin.execute(sql`update memories set source_tier = 3 where id = ${id}`);
      await fx.index({ kind: 'memory', id }, axisVector(a));

      const { quotes } = await check(id);
      expect(quotes).toEqual([0.2, 0.3, 0.4, 0.5, 0.6].map((tilt) => `Trusted at ${tilt} (${a})`));
    },
  );

  it('are found by the vector walk in a place with more than 5,000, and read whole at 5,000', async () => {
    const a = nextAxis();
    const place = await folder('trusted');
    await memoryAt('Marrow Bay renews in May.', place, 2, axisVector(a, 0.3));
    await crowd(place, 3, EXACT_MAX);
    const above = await check(
      await save('Marrow Bay renews in spring.', axisVector(a), 'clients/trusted'),
    );
    expect(above.quotes).toEqual(['Marrow Bay renews in May.']);
    expect(above.reads).toHaveLength(2);
    expect(above.reads[1]).toContain(VECTOR_INDEX);

    await fx.admin.execute(sql`
      update memories set status = 'retired'
      where id = (select id from memories where dedupe_key like ${`crowd-${place}-%`} limit 1)`);
    const atMost = await check(
      await save('Marrow Bay renews before June.', axisVector(a), 'clients/trusted'),
    );
    expect(atMost.quotes).toEqual(['Marrow Bay renews in May.']);
    expect(atMost.reads[1]).toContain(TRUSTED_INDEX);
    expect(atMost.reads[1]).not.toContain(VECTOR_INDEX);
  });

  it('are never read through their index in a place with more than 5,000', async () => {
    // Two in three of the place are not trusted, so for a statement that may use the index it is the
    // cheapest way in once the vector index is out (plain index scans off; the others can be bitmaps).
    const place = await folder('large');
    await crowd(place, 3, EXACT_MAX + 1);
    await crowd(place, 4, 2 * EXACT_MAX);
    const id = await save('Orrin Vale moved to Leeds.', axisVector(nextAxis()), 'clients/large');
    for (const off of [[], ['enable_indexscan']]) {
      const { reads } = await check(id, { off });
      expect(reads).toHaveLength(2);
      expect(reads[0]).toEqual([TRUSTED_INDEX]);
      expect(reads[1]).not.toContain(TRUSTED_INDEX);
      await fx.admin.execute(sql`update memories set verify_state = 'waiting' where id = ${id}`);
    }
  });

  // Last: on some of the index's graphs a walk no longer gets past its 300 vectors to another test's.
  it('are read whole in a crowded place, where the vector walk stops before the near one', async () => {
    const a = nextAxis();
    const place = await folder('crowded');
    await crowd(place, 4, 300, a);
    await memoryAt('Tolvane signed for 40 seats.', place, 3, axisVector(a, 0.5));
    const id = await save('Tolvane has 40 seats.', axisVector(a), 'clients/crowded');
    await fx.sql`analyze memories, chunks, chunk_embeddings`;

    const { quotes, reads } = await check(id, { cut: true });
    expect(quotes).toEqual(['Tolvane signed for 40 seats.']);
    expect(reads).toHaveLength(2); // the count, then the read
    expect(reads[0]).toEqual([TRUSTED_INDEX]);
    expect(reads[1]).toContain(TRUSTED_INDEX);
    expect(reads[1]).not.toContain(VECTOR_INDEX);
  });
});
