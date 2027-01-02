import { randomUUID } from 'node:crypto';
import { withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEvidence, saveLoopMemory } from '../../src/loop/save.ts';
import { mergeDuplicate } from '../../src/memories/dedupe.ts';
import { remember } from '../../src/memories/remember.ts';
import { insertSource } from '../../src/memories/store.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import type { Ctx, SourceTier } from '../../src/types.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

let f: Fixture;
beforeAll(async () => {
  f = await lifecycleFixture();
}, 60_000);
afterAll(() => f?.close());

let n = 0;
/** A memory a@test saves through remember in clients/acme; its id and its own source's id. */
async function saved(kind: 'agent_save' | 'import' = 'agent_save', ref: string | null = null) {
  n += 1;
  const { memory } = await remember(f.ctx, f.asA, {
    text: `Acme fact number ${n} for the delete tests.`,
    folder: 'clients/acme',
    source: { kind, ref },
  });
  const [row] = await f.seed`select source_item_id from memories where id = ${memory.id}`;
  return { id: memory.id, sourceId: row?.source_item_id as string };
}
const session = async () => {
  n += 1;
  return (
    await createSource(f.ctx, f.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: `user: item ${n}\nassistant: noted ${n}.`,
    })
  ).id;
};
const quote = (memoryId: string, sourceId: string) => f.seed`
  insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
  values (${f.ws}, ${memoryId}, ${sourceId}, ${Buffer.from([0])})`;
const alive = async (memoryId: string) =>
  (await f.seed`select 1 from memories where id = ${memoryId}`).length === 1;
const tier = async (memoryId: string) =>
  (await f.seed`select source_tier from memories where id = ${memoryId}`)[0]?.source_tier;
const sourceTier = async (sourceId: string) =>
  (await f.seed`select source_tier from source_items where id = ${sourceId}`)[0]?.source_tier;
/** The tier a memory's quote from this source was saved with (memory_evidence.source_tier). */
const quoteTier = async (memoryId: string, sourceId: string) =>
  (
    await f.seed`
      select source_tier from memory_evidence
       where memory_id = ${memoryId} and source_item_id = ${sourceId}`
  )[0]?.source_tier;
/** a@test's agent saves this text in clients/acme through remember: tier 4, waiting for its check. */
async function agentSaves(text: string) {
  const { memory } = await remember(f.ctx, f.asAgent, { text, folder: 'clients/acme' });
  const [row] = await f.seed`select source_item_id from memories where id = ${memory.id}`;
  return { id: memory.id, sourceId: row?.source_item_id as string };
}
/**
 * a@test saves a reworded version on the web, as remember's merge path keeps it (D12): a source of
 * its own, quoted by the memory, which takes the save's tier. Answers that source's id.
 */
const personRestates = (memoryId: string, text: string) =>
  withPrincipal(f.app, f.asA, async (tx) => {
    const sourceId = await insertSource(tx, f.ctx, f.asA, {
      kind: 'agent_save',
      folderNodeId: await f.nodeId('clients/acme'),
      ownerPrincipalId: null,
      externalRef: null,
      content: text,
      hashed: randomUUID(), // a row of its own whatever was saved before
    });
    await mergeDuplicate(tx, f.ctx, f.asA, memoryId, sourceId, text);
    return sourceId;
  });
const event = async (sourceId: string) =>
  (
    await f.seed`
      select detail from audit_events where action = 'source.delete' and resource_id = ${sourceId}`
  )[0]?.detail;
/**
 * The memories rows delete_source reads, in a@test's transaction with the planner settings given.
 * pg_stat_xact_user_tables also holds the reads of earlier transactions on the same connection
 * until the server flushes them (at most once a second), so the delete's own reads are the
 * difference across it: read on its own, the earlier tests' deletes once added up to 125.
 */
const deleteReading = (sourceId: string, settings: string[] = []) =>
  withPrincipal(f.app, f.asA, async (tx) => {
    for (const setting of settings) await tx.execute(sql.raw(`set local ${setting}`));
    const read = async () =>
      (
        await tx.execute<{ n: number }>(sql`
          select (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as n
            from pg_stat_xact_user_tables where relname = 'memories'`)
      )[0]?.n ?? 0;
    const before = await read();
    await tx.execute(sql`select * from delete_source(${sourceId}::uuid)`);
    return (await read()) - before;
  });

describe('delete_source for agent saves and imports (item 30)', () => {
  it('deletes an agent save and the memory only it supported, with its chunks', async () => {
    const memory = await saved();
    await deleteSource(f.ctx, f.asA, { id: memory.sourceId });
    expect(await alive(memory.id)).toBe(false);
    expect(
      (await f.seed`select 1 from chunks where owner_kind = 'memory' and owner_id = ${memory.id}`)
        .length,
    ).toBe(0);
    expect(await event(memory.sourceId)).toEqual({ kind: 'agent_save', quotes: 0, memories: 1 });
  });

  it('deletes an import source and its memory', async () => {
    const memory = await saved('import', 'import-line-1');
    await deleteSource(f.ctx, f.asA, { id: memory.sourceId });
    expect(await alive(memory.id)).toBe(false);
  });

  it('keeps a saved memory a session quoted while that quote is left, and deletes it with the last source', async () => {
    const memory = await saved();
    const s = await session();
    await quote(memory.id, s);
    await deleteSource(f.ctx, f.asA, { id: memory.sourceId });
    expect(await alive(memory.id)).toBe(true); // the session still supports it
    await deleteSource(f.ctx, f.asA, { id: s });
    expect(await alive(memory.id)).toBe(false); // no source left
  });

  it('keeps a saved memory when only a session that quoted it goes', async () => {
    const memory = await saved();
    const s = await session();
    await quote(memory.id, s);
    await deleteSource(f.ctx, f.asA, { id: s });
    expect(await alive(memory.id)).toBe(true); // its own source is left
  });

  it('keeps a memory with a merged save as a quote when its own source goes, and drops it with that quote', async () => {
    const memory = await saved();
    const merged = await saved(); // another save in the same place, as dedupe adds it
    await quote(memory.id, merged.sourceId);
    await deleteSource(f.ctx, f.asA, { id: memory.sourceId });
    expect(await alive(memory.id)).toBe(true);
    await deleteSource(f.ctx, f.asA, { id: merged.sourceId });
    expect(await alive(memory.id)).toBe(false);
    expect(await alive(merged.id)).toBe(false); // its own source went too
  });

  it('takes the tier its source gave a memory that outlives it, and never makes it stronger (task 112)', async () => {
    // a@test's web save (tier 1), quoted word for word by a session: it lives on at the session's 3.
    const person = await saved();
    expect(await tier(person.id)).toBe(1);
    await quote(person.id, await session());
    await deleteSource(f.ctx, f.asA, { id: person.sourceId });
    expect(await alive(person.id)).toBe(true);
    expect(await tier(person.id)).toBe(3);
    // The session that quoted a person's save cannot have given it tier 1: the tier stays.
    const kept = await saved();
    const quoting = await session();
    await quote(kept.id, quoting);
    await deleteSource(f.ctx, f.asA, { id: quoting });
    expect(await tier(kept.id)).toBe(1);
    // A session lifted an agent's save to 3: without it, the agent's own source gives 4 again.
    n += 1;
    const { memory } = await remember(f.ctx, f.asAgent, {
      text: `Acme fact number ${n} for the delete tests.`,
      folder: 'clients/acme',
    });
    const lifting = await session();
    await quote(memory.id, lifting);
    await f.seed`update memories set source_tier = 3 where id = ${memory.id}`;
    await deleteSource(f.ctx, f.asA, { id: lifting });
    expect(await tier(memory.id)).toBe(4);
    // A tier 6 memory a person's save supports stays 6 when that save goes.
    const web = await saved();
    await quote(web.id, await session());
    await f.seed`update memories set source_tier = 6 where id = ${web.id}`;
    await deleteSource(f.ctx, f.asA, { id: web.sourceId });
    expect(await tier(web.id)).toBe(6);
  });

  it("stamps each save's source with the tier the save had, the strongest when two saves share it (task 145)", async () => {
    expect(await sourceTier((await saved()).sourceId)).toBe(1); // a person in the web app
    expect(await sourceTier((await saved('import', 'import-line-2')).sourceId)).toBe(5);
    expect(await sourceTier(await session())).toBeNull(); // the loop tiers each quote of it
    n += 1;
    const text = `Acme fact number ${n} for the delete tests.`;
    const agent = await agentSaves(text);
    expect(await sourceTier(agent.sourceId)).toBe(4);
    // Rejected, the agent's memory frees its key: a@test saving the same words in the same place
    // makes a new memory on the same source, which now carries a person's save too. Its hash names
    // whom the saver acts for, and the agent is a@test's own: one saver (DEV-20542).
    await f.seed`update memories set status = 'rejected', valid_to = now() where id = ${agent.id}`;
    const { memory } = await remember(f.ctx, f.asA, { text, folder: 'clients/acme' });
    const [row] = await f.seed`select source_item_id from memories where id = ${memory.id}`;
    expect(row?.source_item_id).toBe(agent.sourceId);
    expect(await sourceTier(agent.sourceId)).toBe(1);
  });

  it("keeps a person's tier on a memory when the agent's source goes and the person's save is left (task 145)", async () => {
    const agent = await agentSaves('Globex invoices in euros.');
    expect(await tier(agent.id)).toBe(4);
    await personRestates(agent.id, 'Globex sends every invoice in euros.');
    expect(await tier(agent.id)).toBe(1);
    await deleteSource(f.ctx, f.asA, { id: agent.sourceId });
    expect(await alive(agent.id)).toBe(true);
    // Read by its kind, the person's save (agent_save) gave 4: base 0.5, under the recall floor.
    expect(await tier(agent.id)).toBe(1);
  });

  it("has a memory checked when the delete leaves it at an agent's tier with no check (task 145)", async () => {
    const agent = await agentSaves('Globex pays its invoices within 30 days.');
    const person = await personRestates(agent.id, 'Globex settles every invoice in 30 days.');
    const check = async () => ({
      ...(await f.seed`select source_tier, verify_state from memories where id = ${agent.id}`)[0],
    });
    expect(await check()).toEqual({ source_tier: 1, verify_state: null }); // the lift cleared waiting
    const sent: { name: string; data: unknown }[] = [];
    const queue = {
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return 'job';
      },
    } as unknown as Ctx['queue'];
    await deleteSource({ ...f.ctx, queue }, f.asA, { id: person });
    expect(await check()).toEqual({ source_tier: 4, verify_state: 'waiting' });
    expect(sent).toEqual([
      { name: 'memory-verify', data: { workspaceId: f.ws, memoryId: agent.id } },
    ]);
  });

  it('puts a quarantined memory back at tier 6 when the source that lifted it goes (task 163)', async () => {
    const text = 'Acme moves its renewal to April.';
    const acme = await f.nodeId('clients/acme');
    const loopSaves = (sourceItemId: string, sourceTier: 3 | 6) =>
      withLoop(f.loop, f.ws, (tx, agentId) =>
        saveLoopMemory(tx, f.deps, agentId, {
          text,
          kind: 'fact',
          folderNodeId: acme,
          ownerPrincipalId: null,
          sourceItemId,
          quote: text,
          sourceTier,
        }),
      );
    // Web output in one session: tier 6, quarantined.
    const { memoryId } = await loopSaves(await session(), 6);
    expect(await tier(memoryId)).toBe(6);
    // Another session's conversation says the same words: the trusted repeat frees it (liftTier).
    const lifting = await session();
    expect((await loopSaves(lifting, 3)).memoryId).toBe(memoryId);
    expect(await tier(memoryId)).toBe(3);
    // That session goes: only the web output supports it now. Read by its kind, the session that
    // is left gave 3, and the memory stayed trusted.
    await deleteSource(f.ctx, f.asA, { id: lifting });
    expect(await alive(memoryId)).toBe(true);
    expect(await tier(memoryId)).toBe(6);
    // a@test's web save of the same words lifts it to 1, and deleting that save puts it back at 6.
    const { memory } = await remember(f.ctx, f.asA, { text, folder: 'clients/acme' });
    expect(memory.id).toBe(memoryId);
    expect(await tier(memoryId)).toBe(1);
    const [save] = await f.seed`
      select e.source_item_id from memory_evidence e join source_items s on s.id = e.source_item_id
       where e.memory_id = ${memoryId} and s.kind = 'agent_save'`;
    await deleteSource(f.ctx, f.asA, { id: save?.source_item_id });
    expect(await alive(memoryId)).toBe(true);
    expect(await tier(memoryId)).toBe(6);
  });

  it('keeps the stronger of two quotes from one source, so another source going leaves the memory at 3 (task 182)', async () => {
    const text = 'Acme signs its contracts in euros.';
    const acme = await f.nodeId('clients/acme');
    const loopSaves = (sourceItemId: string, sourceTier: SourceTier) =>
      withLoop(f.loop, f.ws, (tx, agentId) =>
        saveLoopMemory(tx, f.deps, agentId, {
          text,
          kind: 'fact',
          folderNodeId: acme,
          ownerPrincipalId: null,
          sourceItemId,
          quote: text,
          sourceTier,
        }),
      );
    // One session quotes it twice: web output first (tier 6), then the person's own line (3).
    const first = await session();
    const { memoryId } = await loopSaves(first, 6);
    expect((await loopSaves(first, 3)).memoryId).toBe(memoryId);
    expect(await tier(memoryId)).toBe(3);
    expect(await quoteTier(memoryId, first)).toBe(3);
    // Another session says the same at 3, and goes: the first session still supports it at 3.
    const other = await session();
    expect((await loopSaves(other, 3)).memoryId).toBe(memoryId);
    await deleteSource(f.ctx, f.asA, { id: other });
    expect(await alive(memoryId)).toBe(true);
    expect(await tier(memoryId)).toBe(3);
  });

  it('never weakens a quote by a later weaker one from the same source, and gives an old one a known tier (task 182)', async () => {
    const text = 'Acme pays its invoices within 30 days.';
    const acme = await f.nodeId('clients/acme');
    const source = await session();
    const { memoryId } = await withLoop(f.loop, f.ws, (tx, agentId) =>
      saveLoopMemory(tx, f.deps, agentId, {
        text,
        kind: 'fact',
        folderNodeId: acme,
        ownerPrincipalId: null,
        sourceItemId: source,
        quote: text,
        sourceTier: 2,
      }),
    );
    const quoteAgain = (sourceId: string, sourceTier: number | null) =>
      withLoop(f.loop, f.ws, (tx) =>
        addEvidence(tx, f.deps, memoryId, sourceId, text, false, sourceTier),
      );
    await quoteAgain(source, 3);
    await quoteAgain(source, null);
    expect(await quoteTier(memoryId, source)).toBe(2);
    // A quote older than the column has no tier: one with none leaves it so, a known one sets it.
    const old = await session();
    await quote(memoryId, old);
    await quoteAgain(old, null);
    expect(await quoteTier(memoryId, old)).toBeNull();
    await quoteAgain(old, 4);
    expect(await quoteTier(memoryId, old)).toBe(4);
    await quoteAgain(old, 5);
    expect(await quoteTier(memoryId, old)).toBe(4);
  });

  it('reads only the memories the source supports, not every memory of the workspace', async () => {
    const acme = await f.nodeId('clients/acme');
    await f.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      select ${f.ws}, ${acme}, ${Buffer.from([0])}, ${f.agentId}, gen_random_uuid()::text
        from generate_series(1, 3000)`;
    await f.seed`analyze memories`;
    await f.seed`analyze memory_evidence`;
    const memory = await saved();
    const read = await deleteReading(memory.sourceId);
    expect(await alive(memory.id)).toBe(false);
    // A scan of the workspace reads the 3,000 others; the delete itself reads 7. The 125 some runs
    // read (DEV-16768) were earlier transactions' reads, which deleteReading now leaves out.
    expect(read).toBeLessThan(100);
  });

  it('reads only the memories the source supports with each index switch off and with a generic plan', async () => {
    // 150 memories in each partial index of memories: superseding, private and sourced, added after
    // the analyze as rows outrun the statistics between autoanalyzes, so the planner still takes
    // those indexes for nearly empty. A plan that reads one by workspace alone reads 150. An
    // "= any" over an empty array matches no row, so the planner may prove any partial index's
    // predicate from it: before task 129 a source that supported no memory read 900 rows here.
    const acme = await f.nodeId('clients/acme');
    const [some] = await f.seed`select id from memories where workspace_id = ${f.ws} limit 1`;
    const held = await session(); // supports the sourced 150; never deleted here
    await f.seed`analyze memories`;
    await f.seed`analyze memory_evidence`;
    await f.seed`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, supersedes_id,
                            source_item_id, text_enc, author_principal_id, dedupe_key)
      select ${f.ws}, case when i % 3 = 1 then null else ${acme}::uuid end,
             case when i % 3 = 1 then ${f.asA.principalId}::uuid end,
             case when i % 3 = 0 then ${some?.id}::uuid end,
             case when i % 3 = 2 then ${held}::uuid end,
             ${Buffer.from([0])}, ${f.agentId}, gen_random_uuid()::text
        from generate_series(1, 450) i`;
    // force_custom_plan: a connection that already holds a generic plan of delete_source would
    // keep it whatever the switches say. One switch at a time: index and bitmap scans off together
    // leave the planner nothing but a scan of the table.
    const plans = [
      ['plan_cache_mode = force_custom_plan'],
      ['plan_cache_mode = force_custom_plan', 'enable_indexscan = off'],
      ['plan_cache_mode = force_custom_plan', 'enable_bitmapscan = off'],
      ['plan_cache_mode = force_custom_plan', 'enable_seqscan = off'],
      ['plan_cache_mode = force_generic_plan'],
    ];
    const tooMany: string[] = [];
    for (const settings of plans) {
      const goes = await saved();
      const outlives = await saved();
      await quote(outlives.id, await session());
      const reads = {
        goes: await deleteReading(goes.sourceId, settings),
        outlives: await deleteReading(outlives.sourceId, settings),
        supportsNone: await deleteReading(await session(), settings),
      };
      for (const [what, read] of Object.entries(reads)) {
        if (read >= 100) tooMany.push(`${settings.join(', ')}: ${what} read ${read}`);
      }
      expect(await alive(goes.id)).toBe(false);
      expect(await alive(outlives.id)).toBe(true);
    }
    expect(tooMany).toEqual([]);
  });

  it('answers 403 to a reader who may not write the folder and 404 to someone who cannot see it, deleting nothing', async () => {
    const memory = await saved();
    await expect(deleteSource(f.ctx, f.asC, { id: memory.sourceId })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(deleteSource(f.ctx, f.asB, { id: memory.sourceId })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await alive(memory.id)).toBe(true);
  });
});
