// DEV-33138: a walk of the vector index that misses a memory said before leaves it twice, and a wide
// walk reads several times the pages. So each of the five callers has its own width (DOUBLE_WALKS;
// docs/measurements.md, "The nearest memory at size", has the measurements), and this pins which
// caller walks how: the two that run all day are paid for on every call. Each runs as the product runs it,
// with the statements it sends written down. There are no lists here: how four of them read those is in
// double-walks-lists.test.ts.
import type { Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { linkDuplicates } from '../../src/dream/steps/links.ts';
import { mergeDuplicates } from '../../src/dream/steps/merge.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { localModelId } from '../../src/embeddings/settings.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { FORGETS_READ_WHOLE, retireRestatedSaves } from '../../src/loop/forgotten.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { remember } from '../../src/memories/remember.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { axisVector, type LoopFixture, loopFixture, recordingDb } from '../loop/helpers.ts';
import { memoryAt } from '../loop/vectors.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());
beforeEach(() => fx.provider.script([]));

/** hnsw.ef_search of every walk `run` makes on `db`: each sets it in the statement before its own. */
async function widths(db: Db, run: (db: Db) => Promise<unknown>): Promise<number[]> {
  const recorded = recordingDb(db);
  await run(recorded.db);
  return recorded.statements.flatMap(({ sql: text, params }, i) => {
    if (!text.includes("current_setting('hnsw.ef_search', true) as ef")) return [];
    expect(recorded.statements[i + 1]?.sql).toContain('<=>');
    // A look asks for the lists after it, by the name of their index.
    return [Number(params.findLast((param) => Number(param) > 0))];
  });
}

const acme = () => ({ folderNodeId: fx.folderId });
async function runIn(folderNodeId: string): Promise<DreamRun> {
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, state, started_at)
    values (${fx.kenso}, ${folderNodeId}, 'running', now()) returning id`;
  return { id: String(row?.id), workspaceId: fx.kenso, folderNodeId, ownerPrincipalId: null };
}

it("a save's duplicate check walks at 1,000", async () => {
  const embed = async () => ({ embedding: axisVector(10), modelId: 'fake' });
  const save = (db: Db) =>
    remember({ ...fx.ctx, db, embed }, fx.asA, {
      text: 'Acme ships from Rotterdam.',
      folder: 'clients/acme',
    });
  expect(await widths(fx.ctx.db, save)).toEqual([1_000]);
});

it("the loop's merge walks at 1,000", async () => {
  const text = 'Acme pays by card.';
  const sourceId = await fx.addSource(`user: any news?\nassistant: ${text}`);
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  const job = { workspaceId: fx.kenso, extractionId: id };
  fx.provider.script([{ answer: { items: [{ text, quote: text, kind: 'fact' }] } }]);
  await runExtraction(fx.deps, job);
  expect(await widths(fx.deps.db, (db) => mergeExtraction({ ...fx.deps, db }, job))).toEqual([
    1_000,
  ]);
});

it('the loop\'s "was this forgotten?" walks at 400, where a place holds too many forgets to read', async () => {
  const { id: folderNodeId } = await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/globex' });
  const saved = await memoryAt(fx, { folderNodeId }, 'Globex is in Lyon.', axisVector(20));
  await fx.sql`
    insert into forgotten_memories (workspace_id, memory_id, model_id, embedding, dedupe_key,
                                    folder_node_id, created_at)
    select ${fx.kenso}, gen_random_uuid(), ${localModelId(fx.deps.env)},
           ${`[${axisVector(900).join(',')}]`}::halfvec(1024), 'bulk-' || i, ${folderNodeId},
           now() - interval '1 day'
      from generate_series(1, ${FORGETS_READ_WHOLE + 1}) as i`;
  const check = (db: Db) => retireRestatedSaves({ ...fx.deps, db }, fx.kenso, [saved]);
  expect(await widths(fx.deps.db, check)).toEqual([400]);
});

it("the dream's merge and its links to other folders walk at 1,000", async () => {
  await memoryAt(fx, acme(), 'Acme renews in May.', axisVector(30));
  const run = await runIn(fx.folderId);
  const merge = await widths(fx.deps.db, (db) => mergeDuplicates({ ...fx.deps, db }, run));
  expect([...new Set(merge)]).toEqual([1_000]);
  const links = await widths(fx.deps.db, (db) => linkDuplicates({ ...fx.deps, db }, run));
  expect([...new Set(links)]).toEqual([1_000]);
});
