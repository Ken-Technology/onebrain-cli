// S-tier task 212 (review A, 5): the loop's forgotten check (isForgotten, src/loop/forgotten.ts)
// read the nearest forgets down forgotten_memories_embedding_hnsw_idx, one index over every
// workspace. That walk is approximate and bounded (hnsw.max_scan_tuples, 20,000 by default, and
// the scan's memory), so where other workspaces held more forgets nearer the candidate than it
// reads, a place with one forget got no candidate and a reworded restatement went through. Here
// another workspace holds 2,000 nearer forgets, the walk stops at 1,000 tuples (the default against
// a table 20 times this size), and seq scans and sorts are priced out, so the planner takes the walk
// wherever the query lets it. The plan of a place with many forgets is checked in
// test/memories/forgotten-after-embed.test.ts.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { localModelId } from '../../src/embeddings/settings.ts';
import { isForgotten } from '../../src/loop/forgotten.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

let fx: LoopFixture;

beforeAll(async () => {
  fx = await loopFixture();
  // Each a cosine of 0.99 or more to axis 200; the forget in kenso below is at 0.958.
  await fx.admin.execute(sql`
    insert into forgotten_memories (workspace_id, memory_id, model_id, embedding, dedupe_key,
                                    folder_node_id, owner_principal_id)
    select ${fx.other}, gen_random_uuid(), ${localModelId(fx.deps.env)},
           ('[' || repeat('0,', 200) || '1,' || repeat('0,', p - 202)
                || (0.05 + (i % 13) * 0.01)::text || repeat(',0', 1024 - p) || ']')::halfvec(1024),
           'other-' || i, null, gen_random_uuid()
      from (select i, 202 + (i % 800) as p from generate_series(1, 2000) as i) g`);
  await fx.admin.execute(sql`analyze forgotten_memories`);
}, 120_000);
afterAll(() => fx?.close());

it('catches a reworded restatement of the one forget in a place, however many nearer forgets other workspaces hold', async () => {
  const { memory } = await remember(fx.ctx, fx.asA, {
    text: 'Acme renews in March.',
    folder: 'clients/acme',
  });
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, axisVector(200, 0.3));
  await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Not true any more' });

  const place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
  const embedded = { vector: axisVector(200), modelId: localModelId(fx.deps.env) };
  const check = (text: string) =>
    withLoop(fx.deps.db, fx.kenso, async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      await tx.execute(sql`set local enable_sort = off`);
      await tx.execute(sql`set local hnsw.max_scan_tuples = 1000`);
      return isForgotten(tx, fx.deps, fx.kenso, place, embedded, text);
    });
  expect(await check('Acme renews each March.')).toBe(true);
  expect(await check('Acme renews in June.')).toBe(false); // other facts: not a restatement
});
