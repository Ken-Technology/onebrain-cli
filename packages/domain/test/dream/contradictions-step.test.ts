import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDream } from '../../src/dream/run.ts';
import { settleContradictions } from '../../src/dream/steps/contradictions.ts';
import type { DreamRun, DreamStep } from '../../src/dream/steps.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import type { LoopDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';
import { fileAt, memoryAt } from '../loop/vectors.ts';

let fx: LoopFixture;
let asAgent: Caller; // an agent of a@test, as packages/domain/test/memories/restore.test.ts makes it
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  asAgent = testCaller({
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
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

/** A queued dream_runs row for `place`, as the hourly check inserts one for runDream. */
async function queuedIn(place: Place): Promise<string> {
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id)
    values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId})
    returning id`;
  return String(row?.id);
}

/** A finished pass of `place` that started now: what each test saves after it is new. */
const passDone = (place: Place) => fx.sql`
  insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at, finished_at)
  values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId}, 'done', now(), now())`;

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

/** Moves when a loop memory's session took place (its source's occurred_at and created_at). */
const statedAt = (memoryId: string, at: string) => fx.sql`
  update source_items set created_at = ${at}::timestamptz, occurred_at = ${at}::timestamptz
  where id = (select source_item_id from memories where id = ${memoryId})`;

/** A person's save in clients/acme (tier 1, no evidence row), chunked, at `vector`. */
async function saved(text: string, vector: number[]) {
  const { memory } = await remember(fx.ctx, fx.asAdmin, { text, folder: 'clients/acme' });
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  return memory.id;
}

const corrects = (memoryId: string) => ({ answer: { decision: 'corrects', memoryId } });
/** The verifier's yes to the statement that stays, which every settle needs (task 168). */
const supported = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
const row = async (id: string) =>
  (
    await fx.sql`select status, prior_status, valid_to, supersedes_id from memories where id = ${id}`
  )[0];
const linksOf = (id: string) => fx.sql`
  select memory_id, other_id, type, created_by from memory_links where memory_id = ${id} or other_id = ${id}`;
const eventsOn = async (action: string, id: string) =>
  (
    await fx.sql`select detail::text as raw from audit_events
                 where workspace_id = ${fx.kenso} and action = ${action} and resource_id = ${id}`
  ).map((event) => JSON.parse(event.raw));
/** Where the run's contradiction step stopped: the memory, or `atStart` when it stored the run's start. */
const pointOf = async (runId: string) =>
  (
    await fx.sql`select contradictions_after_id as id,
                        contradictions_after_at = started_at as "atStart",
                        contradictions_after_at is null as "none"
                 from dream_runs where id = ${runId}`
  )[0];
const endAs = (run: DreamRun, state: 'done' | 'failed') =>
  fx.sql`update dream_runs set state = ${state}, finished_at = now() where id = ${run.id}`;
/** The statement each merge call since `from` was asked about (its new_statement); verifier calls have none. */
const asked = (from: number) =>
  fx.provider.calls
    .slice(from)
    .map((call) => /<new_statement[^>]*>\n([^\n]*)/.exec(String(call.messages[0]?.content))?.[1])
    .filter((statement) => statement !== undefined);
const dreamCalls = async () =>
  (
    await fx.sql`select count(*)::int as n from model_usage
                 where workspace_id = ${fx.kenso} and job_kind = 'dream'`
  )[0]?.n as number;

describe('settleContradictions', () => {
  it('keeps the stronger source whatever the time; the other is retired and superseded', async () => {
    await passDone(acme());
    const person = await saved('Pricing is $30 monthly.', axisVector(400));
    const newer = await loopMemory('Pricing is $25 monthly.', axisVector(400, 0.2)); // tier 3, said later
    const run = await runIn(acme());
    const usedBefore = await dreamCalls();
    fx.sent.length = 0; // remember queued its own chunk job on the same fixture queue
    fx.provider.script([corrects(newer), supported]);

    expect(await settleContradictions(fx.deps, run)).toBe(1);

    // The merge call, then the verifier on the statement that stays, against its own quote (a
    // person's save: its words). The loser's quote contradicts it by definition, so it is not sent.
    expect(fx.provider.calls).toHaveLength(2);
    expect(await dreamCalls()).toBe(usedBefore + 1);
    const verifier = JSON.stringify(fx.provider.calls[1]);
    expect(verifier).toContain('<claim>Pricing is $30 monthly.</claim>');
    expect(verifier).toContain('<quote>Pricing is $30 monthly.</quote>');
    expect(verifier).not.toContain('$25');
    expect(await row(person)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: newer,
    });
    const gone = await row(newer);
    expect(gone).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(gone?.valid_to).not.toBeNull();
    expect(await linksOf(person)).toEqual([]);
    expect(await eventsOn('memory.settle', newer)).toEqual([
      { runId: run.id, winner: person, loser: newer },
    ]);
    expect(fx.sent.map((job) => (job.data as { ownerId: string }).ownerId)).toEqual([newer]);
  });

  it('on the same tier the newer statement stays, whichever was saved first', async () => {
    await passDone(acme());
    const first = await loopMemory('Acme has 45 seats.', axisVector(410));
    const second = await loopMemory('Acme has 40 seats.', axisVector(410, 0.2));
    await statedAt(first, '2026-11-20T10:00:00Z');
    await statedAt(second, '2026-11-18T10:00:00Z'); // saved later, said earlier
    fx.provider.script([corrects(second), supported]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(first)).toMatchObject({ status: 'unreviewed', supersedes_id: second });
    expect(await row(second)).toMatchObject({ status: 'retired' });
  });

  it('on equal tier and time keeps the one saved later live and links the two contradicts', async () => {
    await passDone(acme());
    const older = await loopMemory('Globex renews in May.', axisVector(420));
    const later = await loopMemory('Globex renews in June.', axisVector(420, 0.2));
    await statedAt(older, '2026-11-01T10:00:00Z');
    await statedAt(later, '2026-11-01T10:00:00Z');
    const run = await runIn(acme());
    fx.provider.script([corrects(later), supported]);

    expect(await settleContradictions(fx.deps, run)).toBe(1);

    expect(await row(later)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: older,
    });
    expect(await row(older)).toMatchObject({ status: 'retired' });
    const [low, high] = [older, later].sort();
    expect(await linksOf(later)).toEqual([
      { memory_id: low, other_id: high, type: 'contradicts', created_by: await fx.agentId() },
    ]);
    expect(await eventsOn('memory.link', later)).toEqual([{ otherId: older, type: 'contradicts' }]);
    expect(await eventsOn('memory.settle', older)).toEqual([
      { runId: run.id, winner: later, loser: older },
    ]);
  });

  it('leaves a loser a person restored after a pass that did not finish, when the model names the pair again', async () => {
    await passDone(acme());
    const person = await saved('Acme pays 35 dollars a month.', axisVector(405));
    const loser = await loopMemory('Acme pays 32 dollars a month.', axisVector(405, 0.2));
    fx.provider.script([corrects(loser), supported]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(loser)).toMatchObject({ status: 'retired' });
    expect(await row(person)).toMatchObject({ supersedes_id: loser });

    // That run never finished, so the next pass reads both memories again.
    await restoreMemory(fx.ctx, fx.asAdmin, loser);
    fx.provider.script([corrects(loser)]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(0);
    expect(await row(loser)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await row(person)).toMatchObject({ status: 'unreviewed', supersedes_id: loser });
    expect(await eventsOn('memory.settle', loser)).toHaveLength(1);
  });

  it('leaves a restored loser live too when the winner already superseded another memory', async () => {
    await passDone(acme());
    const person = await saved('Acme pays 36 dollars a month.', axisVector(406));
    const loser = await loopMemory('Acme pays 33 dollars a month.', axisVector(406, 0.2));
    // The winner supersedes a third memory (a rewrite, dream/steps/time.ts): the settle leaves its
    // supersedes_id alone, so only the memory.settle event says the two were settled.
    const third = await loopMemory('Acme paid 30 dollars a month.', axisVector(407));
    await fx.sql`update memories set supersedes_id = ${third} where id = ${person}`;
    fx.provider.script([corrects(loser), supported]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(loser)).toMatchObject({ status: 'retired' });
    expect(await row(person)).toMatchObject({ supersedes_id: third });

    // That run never finished, so the next pass reads both memories again.
    await restoreMemory(fx.ctx, fx.asAdmin, loser);
    fx.provider.script([corrects(loser)]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(0);
    expect(await row(loser)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await row(person)).toMatchObject({ status: 'unreviewed', supersedes_id: third });
    expect(await eventsOn('memory.settle', loser)).toHaveLength(1);
  });

  // S-tier task 123: only a person's restore in the web app keeps a settled pair as it is.
  /**
   * A person's save that settles over a tier-4 loop memory in a pass that finishes, then `by`
   * restores the loser; answers the next pass's settled count and calls, and the two memories.
   */
  async function restoredAfterAPass(by: Caller, axis: number) {
    await passDone(acme());
    const person = await saved(`Renewal ${axis} is in May.`, axisVector(axis));
    const loser = await loopMemory(`Renewal ${axis} is in April.`, axisVector(axis, 0.2), 4);
    fx.provider.script([corrects(loser), supported]);
    const first = await runIn(acme());
    expect(await settleContradictions(fx.deps, first)).toBe(1);
    await fx.sql`update dream_runs set state = 'done', finished_at = now() where id = ${first.id}`;
    await restoreMemory(fx.ctx, by, loser);
    const calls = fx.provider.calls.length;
    fx.provider.script([corrects(person), supported]);
    const settled = await settleContradictions(fx.deps, await runIn(acme()));
    return { settled, calls: fx.provider.calls.length - calls, person, loser };
  }

  it('settles a loser an agent restored after a finished pass again on the next pass', async () => {
    const { settled, calls, person, loser } = await restoredAfterAPass(asAgent, 550);
    expect(settled).toBe(1);
    expect(calls).toBe(2); // the merge call and the verifier
    expect(await row(loser)).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(await row(person)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: loser,
    });
    const settles = await eventsOn('memory.settle', loser);
    expect(settles).toHaveLength(2);
    expect(settles.every((event) => event.winner === person)).toBe(true);
  });

  it("counts a person's restore through the CLI as an agent's", async () => {
    const { settled, loser } = await restoredAfterAPass({ ...fx.asAdmin, via: 'cli' }, 560);
    expect(settled).toBe(1);
    expect(await row(loser)).toMatchObject({ status: 'retired' });
    expect(await eventsOn('memory.settle', loser)).toHaveLength(2);
  });

  it('leaves a loser a person restored in the web app: the next pass does not read it', async () => {
    const { settled, calls, loser } = await restoredAfterAPass(fx.asAdmin, 570);
    expect(settled).toBe(0);
    expect(calls).toBe(0);
    expect(await row(loser)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await eventsOn('memory.settle', loser)).toHaveLength(1);
  });

  it('settles a pair one supersedes the other in only when an agent restored the superseded one', async () => {
    await passDone(acme());
    // A rewrite or a merge put the person's memory in the other's place: supersedes_id, no
    // memory.settle. An agent restores one loser, a person in the web app the other.
    const pairs = [];
    for (const [axis, by] of [
      [580, asAgent],
      [590, fx.asAdmin],
    ] as const) {
      const person = await saved(`Acme office ${axis} is in Berlin.`, axisVector(axis));
      const loser = await loopMemory(`Acme office ${axis} is in Munich.`, axisVector(axis, 0.2), 4);
      await fx.sql`update memories set supersedes_id = ${loser} where id = ${person}`;
      await fx.sql`
        update memories set prior_status = status, status = 'retired', valid_to = now()
        where id = ${loser}`;
      await restoreMemory(fx.ctx, by, loser);
      pairs.push({ person, loser });
    }
    const [byAgent, byPerson] = pairs as [(typeof pairs)[0], (typeof pairs)[0]];
    // The verifier is asked only for the pair that settles: the other was settled before.
    fx.provider.script([corrects(byAgent.loser), supported, corrects(byPerson.loser)]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(byAgent.loser)).toMatchObject({ status: 'retired' });
    expect(await eventsOn('memory.settle', byAgent.loser)).toEqual([
      expect.objectContaining({ winner: byAgent.person, loser: byAgent.loser }),
    ]);
    expect(await row(byPerson.loser)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await eventsOn('memory.settle', byPerson.loser)).toEqual([]);
  });

  it('asks nothing under 0.8, and changes nothing on same, different or a wrong answer', async () => {
    await passDone(acme());
    await loopMemory('Initech renews in May.', axisVector(430));
    await loopMemory('Initech renews in June.', axisVector(430, 0.8)); // 0.781
    const s1 = await loopMemory('Hooli pays by card.', axisVector(440));
    const s2 = await loopMemory('Hooli pays by credit card.', axisVector(440, 0.2));
    const d1 = await loopMemory('Umbrella is in Berlin.', axisVector(450));
    const d2 = await loopMemory('Umbrella has an office in Munich.', axisVector(450, 0.5));
    const e1 = await loopMemory('Soylent ships on Mondays.', axisVector(460));
    const e2 = await loopMemory('Soylent ships on Tuesdays.', axisVector(460, 0.2));
    fx.provider.script([
      { answer: { decision: 'same', memoryId: s2 } },
      { answer: { decision: 'different', memoryId: null } },
      { answer: { verdict: 'not the merge shape' } },
    ]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(0);
    expect(fx.provider.calls).toHaveLength(3);
    for (const id of [s1, s2, d1, d2, e1, e2]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
  });

  // S-tier task 168 (D8): no settle unchecked, as the dream merge.
  it('keeps both when the verifier does not support the statement that stays, or supports it under verifyMinConfidence', async () => {
    await passDone(acme());
    const invoices = await loopMemory('Invoices go out on the 1st.', axisVector(740));
    const renews = await loopMemory('Acme renews on the 1st of March.', axisVector(740, 0.2));
    const seats1 = await loopMemory('Acme has 8 seats.', axisVector(750));
    const seats2 = await loopMemory('Acme has 9 seats.', axisVector(750, 0.2));
    const info = vi.spyOn(log, 'info');
    fx.provider.script([
      corrects(renews),
      { answer: { supported: false, confidence: 0.9, reason: 'not stated' } },
      corrects(seats2),
      { answer: { supported: true, confidence: 0.5, reason: 'unsure' } },
    ]);
    try {
      expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(0);
      for (const pair of [
        [invoices, renews],
        [seats1, seats2],
      ]) {
        expect(info).toHaveBeenCalledWith(
          'The dream settle keeps both: the verifier did not support it',
          expect.objectContaining({ memoryIds: pair, outcome: 'answered' }),
        );
      }
    } finally {
      info.mockRestore();
    }
    expect(fx.provider.calls).toHaveLength(4);
    // On equal tier the newer statement would stay: it is the claim, with its own quote.
    const verifier = JSON.stringify(fx.provider.calls[1]);
    expect(verifier).toContain('<claim>Acme renews on the 1st of March.</claim>');
    expect(verifier).toContain('<quote>Acme renews on the 1st of March.</quote>');
    expect(verifier).not.toContain('Invoices');
    for (const id of [invoices, renews, seats1, seats2]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
      expect(await eventsOn('memory.settle', id)).toEqual([]);
    }
  });

  it('never settles unchecked: uncalibrated or at the cap it calls no model, and the next pass reads the pair', async () => {
    await passDone(acme());
    const older = await loopMemory('Acme bills in euros.', axisVector(760));
    const newer = await loopMemory('Acme bills in dollars.', axisVector(760, 0.2));
    const uncalibrated = {
      ...fx.deps,
      env: {
        ...fx.deps.env,
        MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map(({ verifier: _old, ...entry }) => entry),
      },
    };
    fx.provider.script([corrects(newer), supported]);
    const waited = await runIn(acme());
    expect(await settleContradictions(uncalibrated, waited)).toBe(0);
    await endAs(waited, 'done'); // nothing else waited: the pass ends done
    await fx.sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`;
    try {
      const capped = await runIn(acme());
      expect(await settleContradictions(fx.deps, capped)).toBe(0);
      await endAs(capped, 'failed');
    } finally {
      await fx.sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`;
    }
    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [older, newer]) {
      expect(await row(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
    // The pass that waited read nothing and stored where it would have started, so a done pass
    // skips no memory: the next pass with the verifier settles the pair.
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(asked(0)).toEqual(['Acme bills in euros.']);
    expect(await row(older)).toMatchObject({ status: 'retired' });
  });

  it('retires a loser that an applied change cites: the file is task 13 to fix', async () => {
    await passDone(acme());
    const { nodeId } = await fileAt(fx, 'clients/acme/prices.md', axisVector(470));
    const weak = await loopMemory('Acme pays 20 dollars a seat.', axisVector(480), 4);
    await fx.sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${weak}, ${nodeId}, 'cited', 1)`;
    const strong = await saved('Acme pays 22 dollars a seat.', axisVector(480, 0.2));
    fx.provider.script([corrects(strong), supported]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(await row(weak)).toMatchObject({ status: 'retired' });
    expect(await row(strong)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });

  it("looks only at memories saved since the place's last finished pass, and never across places", async () => {
    const old = await loopMemory('Stark renews in June.', axisVector(490));
    await loopMemory('Stark renews in July.', axisVector(490, 0.2));
    await passDone(acme());
    const mine = { folderNodeId: null, ownerPrincipalId: fx.a };
    await loopMemory('Wayne has 12 seats.', axisVector(500), 3, mine);
    await loopMemory('Wayne has 14 seats.', axisVector(500, 0.2));
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    expect(await row(old)).toMatchObject({ status: 'unreviewed' });
  });

  it('stops between pairs when the job is cancelled', async () => {
    await passDone(acme());
    await loopMemory('Cyberdyne pays yearly.', axisVector(520));
    const c2 = await loopMemory('Cyberdyne pays monthly.', axisVector(520, 0.2));
    const v1 = await loopMemory('Virtucon has 10 seats.', axisVector(530));
    const v2 = await loopMemory('Virtucon has 12 seats.', axisVector(530, 0.2));
    const cancel = new AbortController();
    const provider = fx.provider;
    // The job is cancelled while the first pair's model call runs.
    const cancelling: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...provider,
        complete: (request, schema) => {
          cancel.abort();
          return provider.complete(request, schema);
        },
      }),
    };
    fx.provider.script([corrects(c2), supported, corrects(v2), supported]);

    expect(await settleContradictions(cancelling, await runIn(acme()), cancel.signal)).toBe(1);

    expect(fx.provider.calls).toHaveLength(2); // the first pair's merge call and its verifier
    for (const id of [v1, v2]) expect(await row(id)).toMatchObject({ status: 'unreviewed' });
  });

  it('waits for an embedder that fails: the pass ends waited and the next pass reads the same memories', async () => {
    await passDone(acme());
    await loopMemory('Massive Dynamic pays yearly.', axisVector(540));
    const second = await loopMemory('Massive Dynamic pays monthly.', axisVector(540, 0.2));
    const down: LoopDeps = {
      ...fx.deps,
      embedder: async () => {
        throw new Error('embedder down');
      },
    };
    const steps: [string, DreamStep][] = [['settleContradictions', settleContradictions]];
    const paused = await queuedIn(acme());
    await runDream(down, { workspaceId: fx.kenso, runId: paused }, steps);
    expect(fx.provider.calls).toHaveLength(0);
    expect((await fx.sql`select state from dream_runs where id = ${paused}`)[0]).toEqual({
      state: 'failed',
    });
    // It read nothing, so it stores no point: the next pass starts where this one did.
    expect(await pointOf(paused)).toMatchObject({ id: null, none: true });
    expect(await eventsOn('dream.run', paused)).toEqual([
      { runId: paused, merged: 0, linked: 0, archived: 0, rewritten: 0, settled: 0, waited: true },
    ]);

    fx.provider.script([corrects(second), supported]);
    const next = await queuedIn(acme());
    await runDream(fx.deps, { workspaceId: fx.kenso, runId: next }, steps);
    expect(fx.provider.calls).toHaveLength(2);
    expect((await fx.sql`select state, settled from dream_runs where id = ${next}`)[0]).toEqual({
      state: 'done',
      settled: 1,
    });
  });

  // S-tier task 124: a bounded number of memories per pass, and the next pass goes on after them.
  it('stops at its budget, the next pass goes on after the last memory it read, and back to the normal window at the newest', async () => {
    await passDone(acme());
    const axes = [600, 610, 620];
    const pairs: [string, string][] = [];
    for (const axis of axes) {
      pairs.push([
        await loopMemory(`Plan ${axis} costs 10 dollars.`, axisVector(axis)),
        await loopMemory(`Plan ${axis} costs 12 dollars.`, axisVector(axis, 0.2)),
      ]);
    }
    const passes: DreamRun[] = [];
    for (const [i, [, newer]] of pairs.entries()) {
      const run = await runIn(acme());
      passes.push(run);
      const calls = fx.provider.calls.length;
      fx.provider.script([corrects(newer), supported]);
      // Two memories a pass: the pair's first is asked about, its second has nothing left to offer.
      expect(await settleContradictions(fx.deps, run, undefined, 2)).toBe(1);
      expect(asked(calls)).toEqual([`Plan ${axes[i]} costs 10 dollars.`]);
      // Done, as a run that stops at its budget ends: from its start alone the rest would be missed.
      await endAs(run, 'done');
    }
    expect(await pointOf(passes[0]?.id as string)).toMatchObject({ id: pairs[0]?.[1] });
    expect(await pointOf(passes[1]?.id as string)).toMatchObject({ id: pairs[1]?.[1] });
    // The third read to the newest memory: it stores its own start, the normal window.
    expect(await pointOf(passes[2]?.id as string)).toMatchObject({ id: null, atStart: true });
    for (const pair of pairs) {
      const states = [(await row(pair[0]))?.status, (await row(pair[1]))?.status].sort();
      expect(states).toEqual(['retired', 'unreviewed']);
    }
    await loopMemory('Plan 630 costs 14 dollars.', axisVector(630));
    const later = await loopMemory('Plan 630 costs 15 dollars.', axisVector(630, 0.2));
    const calls = fx.provider.calls.length;
    fx.provider.script([corrects(later), supported]);
    expect(await settleContradictions(fx.deps, await runIn(acme()), undefined, 2)).toBe(1);
    expect(asked(calls)).toEqual(['Plan 630 costs 14 dollars.']);
  });

  it('stores where a cancelled pass stopped, and the next pass goes on after it', async () => {
    // Saved before the last pass: a pass that read `first` again would ask about it again.
    await loopMemory('Hooli XYZ pays yearly.', axisVector(640));
    await passDone(acme());
    const first = await loopMemory('Hooli XYZ pays monthly.', axisVector(640, 0.2));
    await loopMemory('Bream-Hall has 10 seats.', axisVector(650));
    const v2 = await loopMemory('Bream-Hall has 12 seats.', axisVector(650, 0.2));
    const cancel = new AbortController();
    const provider = fx.provider;
    const cancelling: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...provider,
        complete: (request, schema) => {
          cancel.abort();
          return provider.complete(request, schema);
        },
      }),
    };
    fx.provider.script([{ answer: { decision: 'different', memoryId: null } }]);
    const cancelled = await runIn(acme());
    expect(await settleContradictions(cancelling, cancelled, cancel.signal)).toBe(0);
    expect(fx.provider.calls).toHaveLength(1);
    expect(await pointOf(cancelled.id)).toMatchObject({ id: first });
    await endAs(cancelled, 'failed');

    fx.provider.script([corrects(v2), supported]);
    expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(1);
    expect(asked(1)).toEqual(['Bream-Hall has 10 seats.']);
  });

  it('settles a loser an agent restored behind the point of a place over its budget, within two passes', async () => {
    await passDone(acme());
    const person = await saved('Renewal 700 is in May.', axisVector(700));
    const loser = await loopMemory('Renewal 700 is in April.', axisVector(700, 0.2), 4);
    const rest = [
      await loopMemory('Initech has 3 offices.', axisVector(710)),
      await loopMemory('Initech has a cafe.', axisVector(720)),
      await loopMemory('Initech uses Slack.', axisVector(730)),
    ];
    fx.provider.script([corrects(loser), supported]);
    const first = await runIn(acme());
    expect(await settleContradictions(fx.deps, first, undefined, 2)).toBe(1);
    expect(await row(loser)).toMatchObject({ status: 'retired' });
    expect(await pointOf(first.id)).toMatchObject({ id: loser });
    await endAs(first, 'done');
    // The agent brings the loser back: it sits behind the point the next pass goes on from.
    await restoreMemory(fx.ctx, asAgent, loser);

    const calls = fx.provider.calls.length;
    fx.provider.script([corrects(person), supported]);
    const second = await runIn(acme());
    expect(await settleContradictions(fx.deps, second, undefined, 2)).toBe(1);
    expect(asked(calls)).toEqual(['Renewal 700 is in April.']);
    expect(await row(loser)).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(await eventsOn('memory.settle', loser)).toHaveLength(2);
    // The loser counts toward the budget: one memory after the point, not two.
    expect(await pointOf(second.id)).toMatchObject({ id: rest[0] });
  });

  it('stops at a wait for the model and changes nothing', async () => {
    await passDone(acme());
    const w1 = await loopMemory('Tyrell pays yearly.', axisVector(510));
    const w2 = await loopMemory('Tyrell pays monthly.', axisVector(510, 0.2));
    await fx.sql`update loop_settings set enabled = false where workspace_id = ${fx.kenso}`;
    try {
      expect(await settleContradictions(fx.deps, await runIn(acme()))).toBe(0);
    } finally {
      await fx.sql`update loop_settings set enabled = true where workspace_id = ${fx.kenso}`;
    }
    for (const id of [w1, w2]) expect(await row(id)).toMatchObject({ status: 'unreviewed' });
    expect(fx.provider.calls).toHaveLength(0);
  });
});
