import { type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filters, type Kind, nearest, nearestQuery } from '../../src/search/query.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const INDEX = 'chunk_embeddings_embedding_hnsw_idx';
const ALL: Kind[] = ['file', 'skill', 'memory'];

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * A unit vector at cosine similarity s to basis(0), turned k golden angles around it. Every row lies
 * on one sphere through axes 0, 1 and 2, so each has near neighbours on all sides and the HNSW graph
 * links them all, as it does real embeddings. Rows on separate axes would not do: the similarity of
 * two of them is the product of their s, so every row links only to the nearest one, which keeps 32
 * links, and the index could reach 33 rows at most.
 */
const near = (s: number, k: number) =>
  Array.from({ length: 1024 }, (_, j) =>
    j === 0
      ? s
      : j === 1
        ? Math.sqrt(1 - s * s) * Math.cos(k * GOLDEN_ANGLE)
        : j === 2
          ? Math.sqrt(1 - s * s) * Math.sin(k * GOLDEN_ANGLE)
          : 0,
  );

// Readable rows of the current model, similarity 0.80 down to 0.20, 0.03 apart. The first 17
// (0.80 to 0.32) pass the 0.3 floor; the last 4 (0.29 to 0.20) do not.
const FAR = Array.from({ length: 21 }, (_, i) => near(0.8 - i * 0.03, 61 + i));

let fx: Fixture;
const farChunks: string[] = [];

beforeAll(async () => {
  fx = await setup();
  // 60 rows nearer to basis(0) than any readable one (similarity 0.95 down to 0.892): 30 in another
  // workspace, 30 readable but of another model. That is more than hnsw.ef_search (40), so a scan
  // without iterative scan returns only these, and the filters drop them all.
  for (let i = 0; i < 30; i++) {
    await fx.file(`near/other-${i}.md`, `Other ${i}`, {
      embedding: near(0.95 - i * 0.002, 1 + i),
      caller: fx.asAInOther,
    });
    await fx.file(`near/model-${i}.md`, `Model ${i}`, {
      embedding: near(0.95 - i * 0.002, 31 + i),
      modelId: 'some-other-model',
    });
  }
  for (const [i, vector] of FAR.entries()) {
    await fx.file(`far/item-${i}.md`, `Far ${i}`, { embedding: vector });
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      select c.id from chunks c join nodes n on n.id = c.node_id
      where n.workspace_id = ${fx.kenso} and n.path = ${`far/item-${i}.md`}`);
    farChunks.push((row as { id: string }).id);
  }
}, 120_000);
afterAll(() => fx?.close());

type Plan = 'index' | 'exact';

/**
 * Runs fn as a@test in kenso with the planner pushed one way, for this transaction only. On tables
 * this small the planner would read every row and sort, which is exact and proves nothing; on
 * a large table it picks the index by itself. 'index' prices sequential scans and sorts out, so
 * the HNSW index, which returns rows in distance order with no sort, is the way in. 'exact' turns
 * index scans off.
 */
const run = <T>(plan: Plan, fn: (tx: Tx) => Promise<T>) =>
  withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    await tx.execute(
      plan === 'index'
        ? sql`select set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)`
        : sql`select set_config('enable_indexscan', 'off', true)`,
    );
    return fn(tx);
  });

/**
 * 'exact': nearest itself. 'index': the walk nearest falls back to, the iterative scan on and then
 * nearestQuery. nearest ranks a workspace this small exactly, with no walk (DEV-19177).
 */
const vectorSearch = (plan: Plan, vector: number[]) =>
  run(plan, async (tx) => {
    const where = filters(ALL, null, null);
    if (plan === 'exact') return nearest(tx, vector, 'fake', where);
    await tx.execute(sql`select set_config('hnsw.iterative_scan', 'relaxed_order', true)`);
    const rows = await tx.execute<{ id: string }>(nearestQuery(vector, 'fake', where));
    return rows.map((row) => row.id);
  });

describe('the vector index', () => {
  it('is what the search vector query reads', async () => {
    const plan = await run('index', (tx) =>
      tx.execute(
        sql`explain (format json) ${nearestQuery(basis(0), 'fake', filters(ALL, null, null))}`,
      ),
    );
    expect(JSON.stringify(plan)).toContain(`"Index Name":"${INDEX}"`);
  });

  it('walks past nearer rows of another workspace and another model to the readable ones', async () => {
    expect(await vectorSearch('index', basis(0))).toEqual(farChunks.slice(0, 17));
  });

  it('returns what the exact query returns', async () => {
    for (const vector of [basis(0), FAR[3] as number[], FAR[10] as number[]]) {
      const exact = await vectorSearch('exact', vector);
      expect(exact.length).toBeGreaterThan(0);
      expect(await vectorSearch('index', vector)).toEqual(exact);
    }
  });
});
