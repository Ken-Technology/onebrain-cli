// Checklist 12: accuracy by confidence band. Memories are planted at known confidences (their
// tier alone: one source, no use, not verified), the judge's labels on them as the owner role,
// and GET analytics/quality and GET digest report how many of each band the judge found right.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDigest } from '../../src/digest/digest.ts';
import { getQuality } from '../../src/quality/metrics.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;

/** Yesterday 12:00 UTC by the database's clock: inside GET analytics/quality's window. */
const NOON = sql`((date_trunc('day', now() at time zone 'UTC') - interval '12 hours') at time zone 'UTC')`;

/** A live memory of clients/acme whose confidence is its tier's base: 1 0.75, 2 0.65, 4 0.5, 5 0.45, 6 0.2. */
const memory = async (tier: number) => {
  const id = randomUUID();
  await fx.admin.execute(sql`
    insert into memories (id, workspace_id, folder_node_id, text_enc, status, source_tier,
                          author_principal_id, dedupe_key)
    values (${id}, ${fx.kenso}, ${fx.folderId}, decode('00', 'hex'), 'accepted', ${tier},
            ${fx.a}, ${randomUUID()})`);
  return id;
};
/** The judge's label; `confidence` is the memory's when judged, none on a label from before task 198. */
const label = (id: string, value: string, kind = 'memory', confidence: number | null = null) =>
  fx.admin.execute(sql`
    insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label,
                                 writer_kind, endpoint, sampled_at, confidence)
    values (${fx.kenso}, ${kind}, ${id}, ${fx.folderId}, ${value}, 'agent', 'fake', ${NOON},
            ${confidence})`);
/** Who marked the memory wrong, as the usage rollup keeps them. */
const markedWrong = (id: string, by: string) =>
  fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, wrong, wrong_principals)
    values (${fx.kenso}, 'memory', ${id}, 1, array[${by}]::uuid[])`);

beforeAll(async () => {
  fx = await loopFixture();
  const judge = await fx.agentId();
  await label(await memory(6), 'right'); // 0.2
  await label(await memory(6), 'wrong'); // 0.2
  await label(await memory(5), 'right'); // 0.45
  await label(await memory(4), 'stale'); // 0.5
  await label(await memory(2), 'right'); // 0.65
  // 0.65 when judged: the judge's own vote, which it cast with this label, is not counted.
  const judged = await memory(2);
  await label(judged, 'wrong');
  await markedWrong(judged, judge);
  await label(await memory(1), 'right'); // 0.75
  // 0.6: a person's vote counts. 0.6 is the floor, the first value of its band.
  const doubted = await memory(1);
  await label(doubted, 'right');
  await markedWrong(doubted, fx.b);
  await label(randomUUID(), 'wrong', 'improvement'); // a change has no confidence
  // 0.75 now (a person's save lifted it to tier 1 after the judge looked): the 0.25 the judge
  // stored with its label decides its band.
  await label(await memory(1), 'right', 'memory', 0.25);
});
afterAll(() => fx?.close());

describe('accuracy by confidence band', () => {
  it('counts the judged memories right in each band of their confidence when judged', async () => {
    const quality = await getQuality(fx.ctx, fx.asAdmin, {});
    expect(quality.byConfidence).toEqual([
      { from: 0, to: 0.3, accuracy: { numerator: 2, denominator: 3 } },
      { from: 0.3, to: 0.6, accuracy: { numerator: 1, denominator: 2 } },
      { from: 0.6, to: 0.75, accuracy: { numerator: 2, denominator: 3 } },
      { from: 0.75, to: 1, accuracy: { numerator: 1, denominator: 1 } },
    ]);
  });

  it("shows the bands beside the digest's accuracy for the week the labels fell in", async () => {
    const [week] = await fx.admin.execute<{ week: string }>(
      sql`select to_char(${NOON} at time zone 'UTC', 'IYYY-"W"IW') as week`,
    );
    const digest = await getDigest(fx.ctx, fx.asAdmin, { week: week?.week as string });
    expect(digest.accuracy).toMatchObject({ sampled: 10, right: 6, wrong: 3, stale: 1 });
    expect(digest.accuracy?.byConfidence).toEqual([
      { from: 0, to: 0.3, sampled: 3, right: 2 },
      { from: 0.3, to: 0.6, sampled: 2, right: 1 },
      { from: 0.6, to: 0.75, sampled: 3, right: 2 },
      { from: 0.75, to: 1, sampled: 1, right: 1 },
    ]);
  });
});
