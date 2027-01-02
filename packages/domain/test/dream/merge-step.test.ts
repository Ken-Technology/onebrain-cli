import { log } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinTwins, memoriesOf, type Row } from '../../src/access-rules/check.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { runDream } from '../../src/dream/run.ts';
import { MERGE_CALLS_PER_RUN, mergeDuplicates } from '../../src/dream/steps/merge.ts';
import type { DreamRun, DreamStep } from '../../src/dream/steps.ts';
import { dreamTick } from '../../src/dream/tick.ts';
import { remember } from '../../src/memories/remember.ts';
import { createFolder } from '../../src/tree/folders.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';
import { fileAt, memoryAt } from '../loop/vectors.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
});

type Place = { folderNodeId: string | null; ownerPrincipalId: string | null };
const acme = (): Place => ({ folderNodeId: fx.folderId, ownerPrincipalId: null });

/** A dream_runs row for `place`, as task 37 makes one: `running`, started now. */
async function runIn(place: Place): Promise<DreamRun> {
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at)
    values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId}, 'running', now())
    returning id`;
  return { id: String(row?.id), workspaceId: fx.kenso, ...place };
}

/**
 * A finished pass of `place` that started now, after the place's full sweep (task 183): what each
 * test saves after it is new.
 */
const passDone = (place: Place) => fx.sql`
  insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at,
                          finished_at, merge_sweep)
  values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId}, 'done', now(), now(),
          'done')`;

/** A loop memory in clients/acme (unless `place`), at `vector`, at `tier` (3 unless given). */
async function loopMemory(text: string, vector: number[], tier = 3, place?: Place) {
  const where = place ?? acme();
  const id = await memoryAt(
    fx,
    where.folderNodeId
      ? { folderNodeId: where.folderNodeId }
      : { folderNodeId: null, ownerPrincipalId: where.ownerPrincipalId ?? fx.a },
    text,
    vector,
  );
  await fx.sql`update memories set source_tier = ${tier} where id = ${id}`;
  return id;
}

/** A person's save in clients/acme (tier 1, no evidence row), chunked, at `vector`. */
async function saved(text: string, vector: number[]) {
  const { memory } = await remember(fx.ctx, fx.asAdmin, { text, folder: 'clients/acme' });
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  return memory.id;
}

const same = (memoryId: string) => ({ answer: { decision: 'same', memoryId } });
/** The verifier's yes to the statement that stays, which every merge needs. */
const supported = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
const row = async (id: string) =>
  (
    await fx.sql`select status, prior_status, valid_to, source_item_id, supersedes_id, source_tier
                 from memories where id = ${id}`
  )[0];
const sourcesOf = async (id: string) =>
  (await fx.sql`select source_item_id from memory_evidence where memory_id = ${id}`).map(
    (r) => r.source_item_id as string,
  );
/** Where the run's merge stopped (resume.ts): the last memory it finished, or its start and no id. */
const pointOf = async (runId: string) =>
  (
    await fx.sql`select merge_after_id as id, merge_after_at = started_at as "at_start"
                 from dream_runs where id = ${runId}`
  )[0];
const different = { answer: { decision: 'different', memoryId: null } };
/** fx.deps with no verifier calibration on any endpoint. */
const uncalibrated = (): LoopDeps => ({
  ...fx.deps,
  env: {
    ...fx.deps.env,
    MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map(({ verifier: _old, ...entry }) => entry),
  },
});
const dreamCalls = async () =>
  (
    await fx.sql`select count(*)::int as n from model_usage
                 where workspace_id = ${fx.kenso} and job_kind = 'dream'`
  )[0]?.n as number;

describe('mergeDuplicates', () => {
  it("merges two memories of one place that say the same thing: 18's ladder keeps the stronger source, which takes the other's sources and supersedes it", async () => {
    await passDone(acme());
    const loopOne = await loopMemory('Acme pays its invoices within 30 days.', axisVector(100));
    // Its quote is a line the person typed in the session (task 135), at a conversation's tier.
    await fx.sql`update memory_evidence set person_turn = true, source_tier = 3
                 where memory_id = ${loopOne}`;
    const person = await saved('Acme pays invoices in 30 days.', axisVector(100, 0.2));
    const run = await runIn(acme());
    const usedBefore = await dreamCalls();
    fx.sent.length = 0; // remember queued its own chunk job on the same fixture queue
    // person is the newer: it is looked at with loopOne, its older neighbour, offered.
    fx.provider.script([same(loopOne), supported]);

    expect(await mergeDuplicates(fx.deps, run)).toBe(1);

    expect(fx.provider.calls).toHaveLength(2);
    expect(await dreamCalls()).toBe(usedBefore + 1);
    // The person's save (tier 1) stays; the loop memory (tier 3) goes.
    const gone = await row(loopOne);
    expect(gone).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(gone?.valid_to).not.toBeNull();
    expect(await row(person)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: loopOne,
    });
    // The survivor now has the loop memory's source as evidence; its own source needs none. The
    // quote still says the person typed it, and keeps its tier (task 163).
    expect(await sourcesOf(person)).toEqual([gone?.source_item_id]);
    expect(
      await fx.sql`select person_turn, source_tier from memory_evidence where memory_id = ${person}`,
    ).toEqual([{ person_turn: true, source_tier: 3 }]);
    const [first, second] = [loopOne, person].sort() as [string, string];
    expect(
      await fx.sql`select memory_id, other_id, type, created_by from memory_links
                   where memory_id = ${first} and other_id = ${second}`,
    ).toEqual([
      { memory_id: first, other_id: second, type: 'duplicate', created_by: await fx.agentId() },
    ]);
    const events = await fx.sql`
      select detail::text as raw from audit_events
      where workspace_id = ${fx.kenso} and action = 'memory.merge' and resource_id = ${loopOne}`;
    expect(events.map((event) => JSON.parse(event.raw))).toEqual([{ runId: run.id, into: person }]);
    expect(fx.sent.map((job) => (job.data as { ownerId: string }).ownerId)).toEqual([loopOne]);
  });

  it("copies a saved memory's own source when the saved one is retired", async () => {
    await passDone(acme());
    const agentSave = await saved(
      'Acme invoices go to the billing desk in Rotterdam.',
      axisVector(110),
    );
    await fx.sql`update memories set source_tier = 4 where id = ${agentSave}`; // as an agent's save
    const strong = await loopMemory(
      'Acme sends invoices to its Rotterdam billing desk.',
      axisVector(110, 0.2),
      2,
    );
    fx.provider.script([same(agentSave), supported]);
    expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(agentSave)).toMatchObject({ status: 'retired' });
    const own = (await row(agentSave))?.source_item_id;
    expect(await sourcesOf(strong)).toContain(own);
  });

  it('asks nothing under DEDUPE_SIMILARITY or across different numbers, and changes nothing on corrects, different or a wrong answer', async () => {
    await passDone(acme());
    await loopMemory('Globex renews every spring.', axisVector(120));
    await loopMemory('Globex renews in spring each year.', axisVector(120, 0.5)); // 0.894
    const n1 = await loopMemory('Initech has 40 seats.', axisVector(125));
    const n2 = await loopMemory('Initech has 45 seats.', axisVector(125, 0.2)); // 0.981, other number: 42's
    const c1 = await loopMemory('Initech signs two-year contracts.', axisVector(130));
    const c2 = await loopMemory('Initech signs contracts for two years.', axisVector(130, 0.2));
    const d1 = await loopMemory('Hooli pays by card.', axisVector(140));
    const d2 = await loopMemory('Hooli pays by credit card.', axisVector(140, 0.2));
    const e1 = await loopMemory('Umbrella is in Berlin.', axisVector(150));
    await loopMemory('Umbrella has an office in Berlin.', axisVector(150, 0.2));
    fx.provider.script([
      { answer: { decision: 'corrects', memoryId: c1 } },
      { answer: { decision: 'different', memoryId: null } },
      { answer: { verdict: 'not the merge shape' } },
    ]);
    expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    // One call per pair at DEDUPE_SIMILARITY or more with the same facts, from its newer memory.
    expect(fx.provider.calls).toHaveLength(3);
    expect(JSON.stringify(fx.provider.calls)).not.toContain('Initech has 4');
    for (const id of [n1, n2, c1, c2, d1, d2, e1]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed' });
    }
  });

  it('never offers a tier 6 memory with a trusted one: no model call, both stay live', async () => {
    await passDone(acme());
    const untrusted = await loopMemory('Acme pays within 45 days.', axisVector(220), 6);
    const person = await saved('Acme pays in 45 days.', axisVector(220, 0.2)); // 0.98
    fx.provider.script([same(person), same(untrusted)]);
    expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [untrusted, person]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
    expect(await sourcesOf(person)).toEqual([]);
  });

  it('merges two tier 6 memories that say the same thing', async () => {
    await passDone(acme());
    const u1 = await loopMemory('Acme has a Lisbon office.', axisVector(230), 6);
    const u2 = await loopMemory('Acme has an office in Lisbon.', axisVector(230, 0.2), 6);
    fx.provider.script([same(u1), supported]);
    expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(u1)).toMatchObject({ status: 'retired' });
    expect(await row(u2)).toMatchObject({ status: 'unreviewed', supersedes_id: u1 });
  });

  it('merges nothing when a memory of the pair became tier 6 while the model answered', async () => {
    await passDone(acme());
    const weak = await loopMemory('Acme pays by bank transfer.', axisVector(240));
    const person = await saved('Acme pays by bank transfer only.', axisVector(240, 0.2));
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      await fx.sql`update memories set source_tier = 6 where id = ${weak}`;
      return complete(...args);
    });
    fx.provider.script([same(weak)]);
    try {
      expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(fx.provider.calls).toHaveLength(1);
    for (const id of [weak, person]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
  });

  it("checks the statement that stays against both memories' quotes, and keeps both when the verifier does not support it", async () => {
    await passDone(acme());
    // sameFacts passes them (one amount), and the model calls them the same.
    const seat = await loopMemory('Pricing is $30 per seat.', axisVector(250));
    const team = await loopMemory('Pricing is $30 per team.', axisVector(250, 0.2));
    const info = vi.spyOn(log, 'info');
    fx.provider.script([
      same(seat),
      { answer: { supported: false, confidence: 0.9, reason: 'per team' } },
    ]);
    try {
      expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
      expect(info).toHaveBeenCalledWith(
        'The dream merge keeps both: the verifier did not support it',
        expect.objectContaining({ memoryIds: [team, seat], outcome: 'answered' }),
      );
    } finally {
      info.mockRestore();
    }
    const verifier = JSON.stringify(fx.provider.calls[1]);
    expect(verifier).toContain('<quote>Pricing is $30 per seat.</quote>');
    expect(verifier).toContain('<quote>Pricing is $30 per team.</quote>');
    for (const id of [seat, team]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
  });

  it('never merges unchecked: uncalibrated or at the cap it calls no model and keeps both', async () => {
    await passDone(acme());
    const v1 = await loopMemory('Acme uses Slack for support.', axisVector(260));
    const v2 = await loopMemory('Acme does support over Slack.', axisVector(260, 0.2));
    fx.provider.script([same(v1), supported]);
    expect(await mergeDuplicates(uncalibrated(), await runIn(acme()))).toBe(0);
    await fx.sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`;
    try {
      expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    } finally {
      await fx.sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`;
    }
    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [v1, v2]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
  });

  it('leaves a pair alone when the memory that would go is cited by an applied change', async () => {
    await passDone(acme());
    const { nodeId } = await fileAt(fx, 'clients/acme/terms.md', axisVector(160));
    const weak = await loopMemory('Acme pays within 30 days of the invoice.', axisVector(170), 4);
    await fx.sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${weak}, ${nodeId}, 'cited', 1)`;
    const strong = await loopMemory(
      'Acme pays 30 days after the invoice.',
      axisVector(170, 0.2),
      1,
    );
    // The verifier would say yes, and is not asked: nothing would merge.
    fx.provider.script([same(weak), supported]);
    expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    expect(fx.provider.calls).toHaveLength(1);
    expect(await row(weak)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await row(strong)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });

  it('leaves a pair alone when a change came to cite the memory that would go while the verifier answered', async () => {
    await passDone(acme());
    const { nodeId } = await fileAt(fx, 'clients/acme/late-terms.md', axisVector(162));
    const weak = await loopMemory('Acme pays its fees every quarter.', axisVector(172), 4);
    const strong = await loopMemory('Acme pays fees each quarter.', axisVector(172, 0.2), 1);
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi
      .spyOn(fx.provider, 'complete')
      .mockImplementationOnce(complete) // whether the two say the same
      .mockImplementationOnce(async (...args) => {
        await fx.sql`
          insert into memory_targets (workspace_id, memory_id, node_id, state, score)
          values (${fx.kenso}, ${weak}, ${nodeId}, 'cited', 1)`;
        return complete(...args);
      });
    fx.provider.script([same(weak), supported]);
    try {
      expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(fx.provider.calls).toHaveLength(2);
    for (const id of [weak, strong]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
  });

  it("looks only at memories saved since the place's last finished pass, and never across places", async () => {
    const old1 = await loopMemory('Stark renews in June.', axisVector(180));
    await loopMemory('Stark renews each June.', axisVector(180, 0.2));
    await passDone(acme());
    // A private place of a@test with a twin of an acme memory: the acme pass does not see it.
    const mine = { folderNodeId: null, ownerPrincipalId: fx.a };
    await loopMemory('Wayne has 12 seats.', axisVector(190), 3, mine);
    await loopMemory('Wayne has 12 seats in all.', axisVector(190, 0.2));
    expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    expect(await row(old1)).toMatchObject({ status: 'unreviewed' });
  });

  it('merges inside a private place, and on the same tier the newer statement stays', async () => {
    const mine = { folderNodeId: null, ownerPrincipalId: fx.a };
    await passDone(mine);
    const p1 = await loopMemory('Lee prefers calls on Tuesdays.', axisVector(200), 3, mine);
    const p2 = await loopMemory('Lee likes calls on Tuesdays.', axisVector(200, 0.2), 3, mine);
    // p1's session took place an hour earlier.
    await fx.sql`
      update source_items set created_at = now() - interval '1 hour', occurred_at = now() - interval '1 hour'
      where id = (select source_item_id from memories where id = ${p1})`;
    fx.provider.script([same(p1), supported]);
    expect(await mergeDuplicates(fx.deps, await runIn(mine))).toBe(1);
    expect(await row(p2)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: p1,
    });
    expect(await row(p1)).toMatchObject({ status: 'retired' });
  });

  it('stops at a wait for the model and returns what it merged, with nothing half done', async () => {
    await passDone(acme());
    const w1 = await loopMemory('Soylent ships from Rotterdam.', axisVector(210));
    const w2 = await loopMemory('Soylent ships out of Rotterdam.', axisVector(210, 0.2));
    await fx.sql`update loop_settings set enabled = false where workspace_id = ${fx.kenso}`;
    try {
      expect(await mergeDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    } finally {
      await fx.sql`update loop_settings set enabled = true where workspace_id = ${fx.kenso}`;
    }
    for (const id of [w1, w2]) expect(await row(id)).toMatchObject({ status: 'unreviewed' });
    expect(fx.provider.calls).toHaveLength(0);
  });

  it('stops on the job signal: with a signal already aborted it asks no model', async () => {
    await passDone(acme());
    const s1 = await loopMemory('Vandelay imports latex.', axisVector(300));
    const s2 = await loopMemory('Vandelay is a latex importer.', axisVector(300, 0.2));
    const cancel = new AbortController();
    cancel.abort();
    fx.provider.script([same(s1), supported]);
    const run = await runIn(acme());
    expect(await mergeDuplicates(fx.deps, run, cancel.signal)).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [s1, s2]) expect(await row(id)).toMatchObject({ status: 'unreviewed' });
    // It stored where it started (the done pass's start), so the next pass reads s1 and s2.
    expect(await pointOf(run.id)).toMatchObject({ id: null, at_start: false });
  });

  it('merges a place bigger than its budget across passes, each after the last one stopped, asking each pair once', async () => {
    await passDone(acme());
    const a1 = await loopMemory('Pied Piper compresses video.', axisVector(310));
    const x1 = await loopMemory('Hooli runs a search engine.', axisVector(320));
    const a2 = await loopMemory('Pied Piper does video compression.', axisVector(310, 0.2));
    const x2 = await loopMemory('Hooli operates a search engine.', axisVector(320, 0.2));
    const b1 = await loopMemory('Raviga invests in startups.', axisVector(330));
    const b2 = await loopMemory('Raviga is a startup investor.', axisVector(330, 0.2));

    // Three memories: a1, x1 and a2. Only a2 has an older neighbour (a1); x1 is not offered x2.
    const first = await runIn(acme());
    fx.provider.script([different]);
    expect(await mergeDuplicates(fx.deps, first, undefined, { memories: 3, calls: 50 })).toBe(0);
    expect(fx.provider.calls).toHaveLength(1);
    expect(JSON.stringify(fx.provider.calls[0])).toContain('Pied Piper compresses video.');
    expect(await pointOf(first.id)).toEqual({ id: a2, at_start: false });

    // x2 is offered x1, the pair the first pass did not ask, and x1 merges into it (on one tier the
    // newer statement stays). The one-call budget then stops it before b1.
    const second = await runIn(acme());
    fx.provider.script([same(x1), supported]);
    expect(await mergeDuplicates(fx.deps, second, undefined, { memories: 1000, calls: 1 })).toBe(1);
    expect(fx.provider.calls).toHaveLength(3);
    expect(await row(x1)).toMatchObject({ status: 'retired' });
    expect(await row(x2)).toMatchObject({ status: 'unreviewed', supersedes_id: x1 });
    expect(await pointOf(second.id)).toEqual({ id: x2, at_start: false });

    // The rest: b2 offered b1. It reads to the newest, so it stores its start.
    const third = await runIn(acme());
    fx.provider.script([different]);
    expect(await mergeDuplicates(fx.deps, third)).toBe(0);
    expect(fx.provider.calls).toHaveLength(4);
    expect(JSON.stringify(fx.provider.calls[3])).toContain('Raviga invests in startups.');
    // No pair was asked twice: a1 and a2 only in the first pass.
    expect(JSON.stringify(fx.provider.calls.slice(1))).not.toContain('Pied Piper');
    expect(await pointOf(third.id)).toEqual({ id: null, at_start: true });
    for (const id of [a1, a2, b1, b2])
      expect(await row(id)).toMatchObject({ status: 'unreviewed' });
    expect(MERGE_CALLS_PER_RUN).toBe(50);
  });

  it('a pass cancelled mid-way stores the last memory it finished, and the next starts after it', async () => {
    await passDone(acme());
    const c1 = await loopMemory('Bluth sells frozen bananas.', axisVector(340));
    const c2 = await loopMemory('Bluth has a frozen banana stand.', axisVector(340, 0.2));
    const d1 = await loopMemory('Sterling Cooper runs ads.', axisVector(350));
    const d2 = await loopMemory('Sterling Cooper is an ad agency.', axisVector(350, 0.2));
    const cancel = new AbortController();
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      cancel.abort(); // the job's expiry, while c2's call runs: c2 still finishes
      return complete(...args);
    });
    const first = await runIn(acme());
    fx.provider.script([different]);
    try {
      expect(await mergeDuplicates(fx.deps, first, cancel.signal)).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(fx.provider.calls).toHaveLength(1);
    expect(await pointOf(first.id)).toEqual({ id: c2, at_start: false });

    const second = await runIn(acme());
    fx.provider.script([same(d1), supported]);
    expect(await mergeDuplicates(fx.deps, second)).toBe(1);
    expect(fx.provider.calls).toHaveLength(3);
    expect(JSON.stringify(fx.provider.calls.slice(1))).not.toContain('Bluth');
    expect(await row(d1)).toMatchObject({ status: 'retired' });
    expect(await row(d2)).toMatchObject({ status: 'unreviewed', supersedes_id: d1 });
    expect(await row(c1)).toMatchObject({ status: 'unreviewed' });
    expect(await pointOf(second.id)).toEqual({ id: null, at_start: true });
  });

  it('a wait for the model mid-pass stores the last memory it finished', async () => {
    await passDone(acme());
    await loopMemory('Dunder Mifflin sells paper.', axisVector(360));
    await loopMemory('Dunder Mifflin is a paper seller.', axisVector(360, 0.2));
    const f1 = await loopMemory('Prestige Worldwide makes music.', axisVector(370));
    await loopMemory('Prestige Worldwide is a music label.', axisVector(370, 0.2));
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      // The cap is reached while e2's call runs: the next call waits.
      await fx.sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`;
      return complete(...args);
    });
    const run = await runIn(acme());
    fx.provider.script([different, different]);
    try {
      expect(await mergeDuplicates(fx.deps, run)).toBe(0);
    } finally {
      spy.mockRestore();
      await fx.sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`;
    }
    expect(fx.provider.calls).toHaveLength(1);
    // f1 finished (no older neighbour); f2's call waited, so the next pass reads f2 again.
    expect(await pointOf(run.id)).toEqual({ id: f1, at_start: false });
  });

  // Last: the hourly check may queue other places of the workspace.
  it('a pass while uncalibrated keeps its window: once calibrated, the next due pass asks the pair', async () => {
    // A place of its own: the runs above stay running in acme, so the hourly check skips it.
    const stark = {
      folderNodeId: (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/stark' })).id,
      ownerPrincipalId: null,
    };
    const u1 = await loopMemory('Stark pays by wire transfer.', axisVector(380), 3, stark);
    const u2 = await loopMemory('Stark pays via wire transfer.', axisVector(380, 0.2), 3, stark);
    await fx.sql`update memories set created_at = created_at - interval '26 hours'
                 where id in (${u1}, ${u2})`;
    const mergeOnly: [string, DreamStep][] = [['mergeDuplicates', mergeDuplicates]];

    // A pass with no calibration, a day ago: it asks no model and ends done.
    const [first] = await fx.sql`
      insert into dream_runs (workspace_id, folder_node_id) values (${fx.kenso}, ${stark.folderNodeId})
      returning id`;
    const firstId = String(first?.id);
    await runDream(uncalibrated(), { workspaceId: fx.kenso, runId: firstId }, mergeOnly);
    expect(fx.provider.calls).toHaveLength(0);
    await fx.sql`update dream_runs set created_at = now() - interval '25 hours',
                                       started_at = now() - interval '25 hours'
                 where id = ${firstId}`;
    expect((await fx.sql`select state from dream_runs where id = ${firstId}`)[0]).toEqual({
      state: 'done',
    });
    // It stored where it would have started (the place's first memory), not its own start.
    expect(await pointOf(firstId)).toEqual({ id: null, at_start: false });

    // The calibration lands; the hourly check queues the place's next pass, which asks the pair.
    await dreamTick(fx.deps);
    const queued = await fx.sql`
      select id from dream_runs where folder_node_id = ${stark.folderNodeId} and state = 'queued'`;
    expect(queued).toHaveLength(1);
    fx.provider.script([same(u1), supported]);
    await runDream(fx.deps, { workspaceId: fx.kenso, runId: String(queued[0]?.id) }, mergeOnly);
    expect(fx.provider.calls).toHaveLength(2);
    expect(await row(u1)).toMatchObject({ status: 'retired' });
    expect(await row(u2)).toMatchObject({ status: 'unreviewed', supersedes_id: u1 });
  });

  it('the first calibrated pass sweeps the place from its first memory, past the points of the passes before the sweeps, and carries the sweep across passes until it reaches the newest', async () => {
    const wayne = {
      folderNodeId: (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/wayne' })).id,
      ownerPrincipalId: null,
    };
    const w1 = await loopMemory('Wayne pays by cheque.', axisVector(390), 3, wayne);
    const w2 = await loopMemory('Wayne pays via cheque.', axisVector(390, 0.2), 3, wayne);
    const s1 = await loopMemory('Wayne ships from Gotham.', axisVector(400), 3, wayne);
    const s2 = await loopMemory('Wayne ships out of Gotham.', axisVector(400, 0.2), 3, wayne);
    await fx.sql`update memories set created_at = created_at - interval '3 days'
                 where id in (${w1}, ${w2}, ${s1}, ${s2})`;
    /** A done pass of the place `hours` ago that saved its start as the merge point, and no sweep. */
    const pastPass = (hours: number) => fx.sql`
      insert into dream_runs (workspace_id, folder_node_id, state, started_at, finished_at,
                              merge_after_at)
      values (${fx.kenso}, ${wayne.folderNodeId}, 'done', now() - make_interval(hours => ${hours}),
              now() - make_interval(hours => ${hours}), now() - make_interval(hours => ${hours}))`;
    const sweepOf = async (runId: string) =>
      (await fx.sql`select merge_sweep from dream_runs where id = ${runId}`)[0]?.merge_sweep;
    // A pass with no calibration from before 178 moved the point past all four two days ago; a
    // calibrated pass from before the sweeps saved its start 12 hours ago, as a server that runs on may hold.
    await pastPass(48);
    await pastPass(12);

    // The sweep starts at w1, two memories a pass: w2 is offered w1 and merges.
    const first = await runIn(wayne);
    fx.provider.script([same(w1), supported]);
    expect(await mergeDuplicates(fx.deps, first, undefined, { memories: 2, calls: 50 })).toBe(1);
    expect(fx.provider.calls).toHaveLength(2);
    expect(await row(w1)).toMatchObject({ status: 'retired' });
    expect(await pointOf(first.id)).toEqual({ id: w2, at_start: false });
    expect(await sweepOf(first.id)).toBe('running');

    // A pass that waits for the verifier keeps the sweep where it stands.
    const waited = await runIn(wayne);
    expect(await mergeDuplicates(uncalibrated(), waited)).toBe(0);
    expect(fx.provider.calls).toHaveLength(2);
    expect(await pointOf(waited.id)).toEqual({ id: w2, at_start: false });
    expect(await sweepOf(waited.id)).toBe('running');

    // The next goes on after w2: s2 is offered s1. It reads to the newest: the sweep is done.
    const second = await runIn(wayne);
    fx.provider.script([different]);
    expect(await mergeDuplicates(fx.deps, second)).toBe(0);
    expect(fx.provider.calls).toHaveLength(3);
    expect(JSON.stringify(fx.provider.calls[2])).toContain('Wayne ships out of Gotham.');
    expect(await pointOf(second.id)).toEqual({ id: null, at_start: true });
    expect(await sweepOf(second.id)).toBe('done');

    // A later pass starts from the point the last one saved, as before: only s3 is read.
    const s3 = await loopMemory(
      'Wayne ships its goods from Gotham.',
      axisVector(400, 0.1),
      3,
      wayne,
    );
    const third = await runIn(wayne);
    fx.provider.script([different]);
    expect(await mergeDuplicates(fx.deps, third)).toBe(0);
    expect(fx.provider.calls).toHaveLength(4);
    expect(JSON.stringify(fx.provider.calls[3])).toContain('Wayne ships its goods from Gotham.');
    expect(await pointOf(third.id)).toEqual({ id: null, at_start: true });
    expect(await sweepOf(third.id)).toBe('done');
    for (const id of [w2, s1, s2, s3])
      expect(await row(id)).toMatchObject({ status: 'unreviewed' });
  });
});

describe("the dream merge and the access check's merge leave the same rows", () => {
  /** What a merge left of a pair, with no ids, so two pairs can be compared. */
  async function left(keep: string, drop: string) {
    const agent = await fx.agentId();
    const dropped = await row(drop);
    const kept = await row(keep);
    const quotes = await fx.sql`
      select id, source_item_id, quote_enc, person_turn, source_tier from memory_evidence
       where memory_id = ${keep} order by created_at, id`;
    const links = await fx.sql`
      select type, created_by from memory_links
       where memory_id = least(${keep}::uuid, ${drop}::uuid)
         and other_id = greatest(${keep}::uuid, ${drop}::uuid)`;
    return {
      dropped: [dropped?.status, dropped?.prior_status, dropped?.valid_to !== null],
      kept: [kept?.status, kept?.valid_to, kept?.supersedes_id === drop, kept?.source_tier],
      quotes: await fx.admin.transaction((tx) =>
        Promise.all(
          quotes.map(async (quote) => {
            const said = await decryptField(
              tx,
              fx.deps,
              fx.kenso,
              'memory_evidence.quote_enc',
              String(quote.id),
              quote.quote_enc as Buffer,
            );
            return {
              fromDropped: quote.source_item_id === dropped?.source_item_id,
              personTurn: quote.person_turn,
              tier: quote.source_tier,
              said: said.replace(/Friday|Monday/, 'DAY'),
            };
          }),
        ),
      ),
      links: links.map((link) => [link.type, link.created_by === agent]),
    };
  }

  /** The same pair merged by the check: `drop` is the one judged, `keep` the twin that is there. */
  async function checkMerge(keep: string, drop: string, words: string) {
    const agentId = await fx.agentId();
    await withLoop(fx.deps.db, fx.kenso, async (tx) => {
      const rows = await memoriesOf(tx, fx.kenso, [keep, drop], true);
      const of = (id: string) => rows.find((found) => found.id === id) as Row;
      await joinTwins(tx, fx.deps, agentId, fx.kenso, of(drop), of(keep), [], words);
    });
  }

  it.each([
    ["a loop memory's quote, which the person typed", 'quoted', 110],
    ["a save's own words, which have no evidence row", 'saved', 111],
  ] as const)('%s', async (_what, kind, axis) => {
    // `keep` wins the dream's ladder: a person's save over a loop memory, and a loop memory of a
    // conversation (tier 3) over an agent's save (tier 4).
    const pair = async (words: string, vector: number[]) => {
      if (kind === 'quoted') {
        const drop = await loopMemory(words, vector);
        await fx.sql`update memory_evidence set person_turn = true, source_tier = 3
                     where memory_id = ${drop}`;
        return { drop, keep: await saved(`${words} Said again.`, vector) };
      }
      const drop = await saved(words, vector);
      await fx.sql`update memories set source_tier = 4 where id = ${drop}`;
      return { drop, keep: await loopMemory(`${words} Said again.`, vector) };
    };
    const words = `Globex ships its boxes on Friday, ${kind}.`;

    await passDone(acme());
    const dreamed = await pair(words, axisVector(axis));
    const run = await runIn(acme());
    // `keep` is the newer of the two, so it is the one looked at, with `drop` offered.
    fx.provider.script([same(dreamed.drop), supported]);
    expect(await mergeDuplicates(fx.deps, run)).toBe(1);
    const byDream = await left(dreamed.keep, dreamed.drop);

    // Other words for the second pair: the first pair's `keep` still holds its own.
    const otherWords = words.replace('Friday', 'Monday');
    const checked = await pair(otherWords, axisVector(axis + 10));
    await checkMerge(checked.keep, checked.drop, otherWords);
    const byCheck = await left(checked.keep, checked.drop);

    expect(byCheck).toEqual(byDream);
    // The loop memory that stays in the second case already has a quote of its own.
    expect(byDream.quotes).toHaveLength(kind === 'quoted' ? 1 : 2);
    expect(byDream.dropped).toEqual(['retired', 'unreviewed', true]);
  });
});
