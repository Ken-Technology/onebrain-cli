import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMemory } from '../../src/memories/get.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { attachConfidence } from '../../src/salience/attach.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Memory } from '../../src/types.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

let fx: Fixture;
let used = '';
let plain = '';

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
  used = (await remember(fx.ctx, fx.asA, { text: 'Used often', folder: 'clients/acme' })).memory.id;
  plain = (await remember(fx.ctx, fx.asA, { text: 'Never used', folder: 'clients/acme' })).memory
    .id;
  // Both tier 4, so the use is what tells them apart (a tier 1 or 2 memory never decays either,
  // but tier 4 shows the numbers task 05 pinned).
  await fx.admin.execute(sql`update memories set source_tier = 4 where id in (${used}, ${plain})`);
  // What the usage-rollup job (task 25) writes for 5 reads by 3 principals today.
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, reads, reach, principals, last_used_at)
    values (${fx.kenso}, 'memory', ${used}, 5, 3,
            array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()], now())`);
});
afterAll(() => fx?.close());

describe('attachConfidence', () => {
  it('sets confidence on each memory from its factors, in one batch', async () => {
    const memories = [{ id: used }, { id: plain }] as Memory[];
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => attachConfidence(tx, memories, new Date()));
    expect(memories.map((m) => m.confidence)).toEqual([0.63, 0.5]);
  });

  it('leaves a memory it cannot see without confidence, and does nothing for none', async () => {
    const hidden = [{ id: used }] as Memory[];
    await withPrincipal(fx.ctx.db, fx.asAInOther, (tx) => attachConfidence(tx, hidden, new Date()));
    expect(hidden[0]?.confidence).toBeUndefined();
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => attachConfidence(tx, [], new Date()));
  });

  it('is on every memory of GET memories, the number GET memories/{id} has from its why', async () => {
    expect((await getMemory(fx.ctx, fx.asB, { id: used })).confidence).toBe(0.63);
    expect((await getMemory(fx.ctx, fx.asB, { id: plain })).confidence).toBe(0.5);
    const page = await listMemories(fx.ctx, fx.asB, {});
    expect(page.data.length).toBeGreaterThanOrEqual(2);
    for (const memory of page.data) {
      expect(memory.confidence).toBeGreaterThanOrEqual(0);
      expect(memory.confidence).toBeLessThanOrEqual(1);
    }
    expect(page.data.find((m) => m.id === used)?.confidence).toBe(0.63);
  });
});
