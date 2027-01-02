// DEV-16065: the loop's target search (targetsFor) and the verifier's file passages walk the HNSW
// index over file chunks alone (306-file-chunk-index.sql), not every chunk of every file version,
// and keep every check they had.
import type { Caller, Db, Tx } from '@onebrain/db';
import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { targetsFor } from '../../src/loop/targets.ts';
import { remember } from '../../src/memories/remember.ts';
import { verifyMemory } from '../../src/verify/memory.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';
import { addRestrictedFolder } from './propose-helpers.ts';
import { embedAt, fileAt } from './vectors.ts';

const FILE_INDEX = 'chunk_embeddings_file_hnsw_idx';
const WHOLE_INDEX = 'chunk_embeddings_embedding_hnsw_idx';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};
/** Every plan node under `node`, itself first. */
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

/**
 * The planner pushed toward an HNSW walk, for the explain only. On tables this small it reads every
 * file chunk and sorts, which is exact and proves nothing; on a large table (15,000 file chunks among
 * a million vectors, as measured) it walks the file index by itself, in the custom and in the
 * generic plan. Sequential scans, bitmap scans and sorts priced out leave the HNSW indexes, which
 * return rows nearest first with no sort, as the way in, and the planner picks between the
 * whole-table index and the file index. As plain joins (main) the search took the whole-table one.
 */
const PUSHED = ['enable_seqscan', 'enable_bitmapscan', 'enable_sort'];
const push = (value: 'on' | 'off') =>
  sql.raw(`select ${PUSHED.map((name) => `set_config('${name}', '${value}', true)`).join(', ')}`);

const dialect = new PgDialect();
const FILE_SEARCH = /with near as materialized[\s\S]*c\.owner_kind = 'file_version'/;

/**
 * `db` that writes down the plan of each file-chunk search, explained as the real role with the
 * real app.* settings and the planner pushed, then runs it for real with the planner as it was:
 * the access functions the search calls (may_feed, readers_of) would plan under the pushed
 * settings too, and slowly. With `pushed` false the plan is the planner's own choice.
 */
function explaining(db: Db, pushed = true): { db: Db; plans: PlanNode[] } {
  const plans: PlanNode[] = [];
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return async (query: SQL) => {
          if (FILE_SEARCH.test(dialect.sqlToQuery(query).sql)) {
            if (pushed) await target.execute(push('off'));
            const [row] = await target.execute<{ 'QUERY PLAN': unknown }>(
              sql`explain (format json) ${query}`,
            );
            if (pushed) await target.execute(push('on'));
            const raw = row?.['QUERY PLAN'];
            const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
              Plan: PlanNode;
            }[];
            plans.push(...parsed.map((entry) => entry.Plan));
          }
          return target.execute(query);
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
  return { db: wrapped, plans };
}

/**
 * The file-chunk search reads chunk_embeddings through the file index alone: never the whole-table
 * index, and never a probe of chunk_embeddings_unique for each current file chunk.
 */
function expectFileIndexWalk(plans: PlanNode[]) {
  expect(plans).toHaveLength(1);
  const nodes = walk(plans[0] as PlanNode);
  const scans = nodes.filter((node) => node['Relation Name'] === 'chunk_embeddings');
  expect(scans.map((node) => node['Index Name'])).toEqual([FILE_INDEX]);
  expect(nodes.some((node) => node['Index Name'] === WHOLE_INDEX)).toBe(false);
  expect(nodes.some((node) => node['Index Name'] === 'chunk_embeddings_unique')).toBe(false);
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
  await addRestrictedFolder(fx, 'secret');
});
afterAll(() => fx?.close());

/** An agent's save in clients/acme; the fake embedder gives its text `vector`. */
async function save(text: string, vector: number[]): Promise<string> {
  fx.vectors.set(text, vector);
  const { memory } = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
  return memory.id;
}

/** A memory chunk of clients/acme at `vector`, written straight into the tables. Its chunk id. */
async function memoryChunk(vector: number[], fileChunk?: boolean): Promise<string> {
  const [chunk] = await fx.sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    values (${fx.kenso}, 'memory', gen_random_uuid(), ${fx.folderId}, 0, decode('00', 'hex'),
            ''::tsvector)
    returning id`;
  const embedding = `[${vector.join(',')}]`;
  await (fileChunk === undefined
    ? fx.sql`
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        values (${fx.kenso}, ${chunk?.id}, ${fx.folderId}, 'fake', ${embedding}::halfvec(1024))`
    : fx.sql`
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding, file_chunk)
        values (${fx.kenso}, ${chunk?.id}, ${fx.folderId}, 'fake', ${embedding}::halfvec(1024),
                ${fileChunk})`);
  return chunk?.id as string;
}

describe('chunk_embeddings.file_chunk', () => {
  it("is true on a file chunk's row and false on a memory chunk's, whatever the writer sent", async () => {
    const a = nextAxis();
    const file = await fileAt(fx, `clients/acme/flag-${a}.md`, axisVector(a));
    const memory = await memoryChunk(axisVector(a));
    const named = await memoryChunk(axisVector(a, 0.1), true);
    const flags = async () =>
      Array.from(
        await fx.admin.execute<{ owner_kind: string; file_chunk: boolean }>(sql`
          select c.owner_kind, e.file_chunk from chunk_embeddings e join chunks c on c.id = e.chunk_id
          where c.owner_id = ${file.versionId} or c.id in (${memory}, ${named})
          order by c.owner_kind`),
        (row) => ({ ...row }),
      );
    const right = [
      { owner_kind: 'file_version', file_chunk: true },
      { owner_kind: 'memory', file_chunk: false },
      { owner_kind: 'memory', file_chunk: false },
    ];
    // The chunk job's insert, a bare insert and an insert that says true for a memory chunk.
    expect(await flags()).toEqual(right);
    // An update that says the opposite is overruled too.
    await fx.sql`
      update chunk_embeddings e set file_chunk = not e.file_chunk
      from chunks c
      where c.id = e.chunk_id and (c.owner_id = ${file.versionId} or c.id in (${memory}, ${named}))`;
    expect(await flags()).toEqual(right);
    // So the file index holds file chunks' vectors and nothing else.
    const [index] = await fx.sql`
      select pg_get_expr(indpred, indrelid) as predicate, indisvalid as valid from pg_index
      where indexrelid = ${FILE_INDEX}::regclass`;
    expect(index).toEqual({ predicate: 'file_chunk', valid: true });
  });
});

describe('the target search', () => {
  it('walks the file index, and still never pairs a shared memory with a file under me/', async () => {
    const a = nextAxis();
    const memoryId = await save(`Brannock renews in ${a} weeks.`, axisVector(a));
    await embedAt(fx, { kind: 'memory', id: memoryId }, axisVector(a));
    const near = await fileAt(fx, `clients/acme/renewal-${a}.md`, axisVector(a, 0.3));
    const far = await fileAt(fx, `clients/acme/terms-${a}.md`, axisVector(a, 0.6));
    // The nearest file of all, under b's me/: a shared memory never feeds it.
    const mine = await fileAt(fx, `me/renewal-${a}.md`, axisVector(a, 0.1), { caller: fx.asB });
    // Nearer still, a memory's chunk: never a target.
    await memoryChunk(axisVector(a, 0.05));

    const run = explaining(fx.deps.db);
    const found = await withLoop(run.db, fx.kenso, (tx) => targetsFor(tx, fx.deps, memoryId));
    expectFileIndexWalk(run.plans);
    expect(found.map((row) => row.nodeId)).toEqual([near.nodeId, far.nodeId]);
    expect(found.map((row) => row.nodeId)).not.toContain(mine.nodeId);
  });
});

describe("the verifier's file passages", () => {
  it('walk the file index, and send only what every reader of the memory reads', async () => {
    const a = nextAxis();
    const memoryId = await save(`Tolvane pays ${a} euros a seat.`, axisVector(a));
    await fileAt(fx, `clients/acme/pricing-${a}.md`, axisVector(a, 0.3), {
      body: `# Pricing\n\nTolvane pays ${a} euros a seat since June.`,
    });
    // Nearer, in a folder that not every reader of clients/acme reads.
    await fileAt(fx, `secret/pricing-${a}.md`, axisVector(a, 0.1), {
      body: `# Pricing\n\nTolvane will pay ${a + 1} euros next year.`,
    });

    const run = explaining(fx.deps.db);
    const before = fx.provider.calls.length;
    fx.provider.script([
      { answer: { supported: true, confidence: 0.9, reason: 'The pricing file says so.' } },
    ]);
    await verifyMemory({ ...fx.deps, db: run.db }, { workspaceId: fx.kenso, memoryId });
    expectFileIndexWalk(run.plans);
    expect(fx.provider.calls).toHaveLength(before + 1);
    const sent = JSON.stringify(fx.provider.calls.at(-1));
    expect(sent).toContain('since June');
    expect(sent).not.toContain('next year');
  });
});

describe('the target search in a big workspace', () => {
  // DEV-33592: with the workspace only in the policy, the planner took it for an average one. Once
  // the statistics showed many workspaces, that looked cheaper to read whole than to walk the index,
  // and a search in a big one read all its file vectors: 628,261 pages in place of 7,602.
  it('walks the file index, however many workspaces the statistics show', async () => {
    const a = nextAxis();
    const memoryId = await save(`Dunmore renews in ${a} weeks.`, axisVector(a));
    await embedAt(fx, { kind: 'memory', id: memoryId }, axisVector(a));
    const near = await fileAt(fx, `clients/acme/dunmore-${a}.md`, axisVector(a, 0.3));
    const far = await fileAt(fx, `clients/acme/dunmore-terms-${a}.md`, axisVector(a, 0.6));
    // A thousand more file chunks, enough that the planner walks by itself. They lie on the arc from
    // the memory through the two files, all beyond the similarity floor, so the graph leads back.
    // They stay, and would fill the walk of a test after this one: keep it the last.
    const big = await fileAt(fx, `clients/acme/big-${a}.md`, axisVector(a, 3));
    await fx.sql`
      with c as (
        insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
        select ${fx.kenso}, 'file_version', ${big.versionId}, ${big.nodeId}, i, '\\x00', ''
          from generate_series(1000, 1999) i
        returning workspace_id, id, node_id, 1.2 + (ordinal - 1000) * 0.0019 as angle)
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, 'fake',
             (select array_agg(case d when ${a}::int then cos(angle)
                                      when ${a}::int + 1 then sin(angle) else 0 end order by d)
                from generate_series(0, 1023) d)::real[]::halfvec(1024)
        from c`;

    const searched = async (workspaces: number) => {
      await fx.sql.unsafe(
        `alter table chunk_embeddings alter workspace_id set (n_distinct = ${workspaces})`,
      );
      await fx.sql`vacuum (analyze) chunk_embeddings`;
      const run = explaining(fx.deps.db, false);
      const found = await withLoop(run.db, fx.kenso, (tx) => targetsFor(tx, fx.deps, memoryId));
      expectFileIndexWalk(run.plans);
      return found.map((row) => row.nodeId);
    };
    try {
      for (const workspaces of [2, 200, 5000]) {
        expect(await searched(workspaces)).toEqual([near.nodeId, far.nodeId]);
      }
    } finally {
      await fx.sql`alter table chunk_embeddings alter workspace_id reset (n_distinct)`;
      await fx.sql`analyze chunk_embeddings`;
    }
  });
});
