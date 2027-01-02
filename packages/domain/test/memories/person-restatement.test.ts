// S-tier task 142: a person's exact restatement of an agent's memory is kept as the person's own
// source, and a contradiction stops capping a memory a person stood behind.
import { type Caller, withPrincipal } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remember } from '../../src/memories/remember.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';

let f: Fixture;
beforeAll(async () => {
  f = await lifecycleFixture();
}, 60_000);
afterAll(() => f?.close());

/** A save in clients/acme: a@test's goes through the web app (tier 1), the agent's is tier 4. */
const save = (caller: Caller, text: string) =>
  remember(f.ctx, caller, { text, folder: 'clients/acme' });
const ownSource = async (memoryId: string) =>
  (await f.seed`select source_item_id from memories where id = ${memoryId}`)[0]
    ?.source_item_id as string;
const quotedBy = async (memoryId: string) =>
  (await f.seed`select source_item_id from memory_evidence where memory_id = ${memoryId}`).map(
    (row) => row.source_item_id as string,
  );
const alive = async (memoryId: string) =>
  (await f.seed`select 1 from memories where id = ${memoryId}`).length === 1;
const factorsOf = async (memoryId: string) => {
  const found = await withPrincipal(f.ctx.db, f.asA, (tx) =>
    loadFactors(tx, [{ kind: 'memory', id: memoryId }]),
  );
  const factors = found.get(`memory:${memoryId}`);
  if (!factors) throw new Error('no factors');
  return factors;
};

// f.asAgent is a@test's agent, so the admin restates it: a@test and their own agent are one saver,
// whose restatement lifts the agent's row (DEV-20542, the last case below).
describe("a person's exact restatement of an agent's memory (item 1)", () => {
  it("is the person's own source, so deleting the agent's source keeps the memory", async () => {
    const text = 'Acme pays by wire transfer only.';
    const agent = await save(f.asAgent, text);
    expect(agent).toMatchObject({ created: true, memory: { sourceTier: 4 } });
    const agentSource = await ownSource(agent.memory.id);

    const person = await save(f.asAdmin, text);
    expect(person).toMatchObject({
      created: false,
      memory: { id: agent.memory.id, sourceTier: 1 },
    });
    const quotes = await quotedBy(agent.memory.id);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).not.toBe(agentSource); // the same words, but the person's own source row

    await deleteSource(f.ctx, f.asA, { id: agentSource });
    expect(await alive(agent.memory.id)).toBe(true);
    expect(await quotedBy(agent.memory.id)).toEqual(quotes);
    // The person's source keeps the tier of their save (task 145), so the memory stays at 1.
    const [left] = await f.seed`select source_tier from memories where id = ${agent.memory.id}`;
    expect(left?.source_tier).toBe(1);
  });

  it('adds no source for a repeat that lifts nothing', async () => {
    const text = 'Acme pays within 14 days.';
    const agent = await save(f.asAgent, text);
    await save(f.asAgent, text); // the same tier
    expect(await quotedBy(agent.memory.id)).toEqual([]);
    await save(f.asAdmin, text); // lifts to 1: one source
    await save(f.asAdmin, text); // already 1
    await save(f.asAgent, text); // weaker
    expect(await quotedBy(agent.memory.id)).toHaveLength(1);
  });

  it("lifts the agent's own row when its person restates it: one saver, no source of its own", async () => {
    const text = 'Acme pays on the first of the month.';
    const agent = await save(f.asAgent, text);
    const agentSource = await ownSource(agent.memory.id);
    expect(await save(f.asA, text)).toMatchObject({
      created: false,
      memory: { id: agent.memory.id, sourceTier: 1 },
    });
    expect(await quotedBy(agent.memory.id)).toEqual([]);
    expect(await ownSource(agent.memory.id)).toBe(agentSource);
    const [row] = await f.seed`select source_tier from source_items where id = ${agentSource}`;
    expect(row?.source_tier).toBe(1);
  });
});

describe('a contradiction a person settled (item 2)', () => {
  it("lets a person's tier 1 restatement of a capped winner reach confidence 0.6", async () => {
    const winner = (await save(f.asAgent, 'Acme pays net 30.')).memory.id;
    const loser = (await save(f.asAgent, 'Acme pays net 45.')).memory.id;
    // As the loop's merge settles a tie on tier and time (loop/merge.ts): the loser is retired and
    // the two are linked contradicts, the smaller id first.
    const [low, high] = [winner, loser].sort() as [string, string];
    await f.seed`update memories set status = 'retired', valid_to = now() where id = ${loser}`;
    await f.seed`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${f.ws}, ${low}, ${high}, 'contradicts', ${f.agentId})`;
    expect((await factorsOf(winner)).contradicted).toBe(true);

    await save(f.asA, 'Acme pays net 30.');
    const factors = await factorsOf(winner);
    expect(factors).toMatchObject({ tier: 1, contradicted: false });
    expect(confidenceOf(factors, new Date()).value).toBeGreaterThanOrEqual(0.6);
    // The loser still meets a statement at least as strong as itself: it stays capped.
    expect((await factorsOf(loser)).contradicted).toBe(true);
  });
});
