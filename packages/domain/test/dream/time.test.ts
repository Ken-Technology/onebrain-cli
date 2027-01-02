// The dream pass's time rewrite (S-tier D39): a plan whose date passed is superseded by "was
// planned for", or by what happened when a newer memory confirms it.
import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { isForgotten } from '../../src/loop/forgotten.ts';
import { forget } from '../../src/memories/forget.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

// A test arms `before` to run once, committed in its own transaction, as the time step reads the
// rewrite's live twin (findLive): a person's forget landing inside the step's transaction.
const twinLookup = vi.hoisted(() => ({ before: null as null | (() => Promise<unknown>) }));
vi.mock('../../src/memories/store.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/memories/store.ts')>();
  return {
    ...real,
    findLive: async (...args: Parameters<typeof real.findLive>) => {
      const before = twinLookup.before;
      twinLookup.before = null;
      if (before) await before();
      return real.findLive(...args);
    },
  };
});

let fx: LoopFixture;
let run: DreamRun;

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

// Every test starts with no live memory in kenso and a new run of clients/acme.
beforeEach(async () => {
  await fx.admin.execute(sql`
    update memories set status = 'retired', valid_to = now()
     where workspace_id = ${fx.kenso} and valid_to is null`);
  const { id } = await fx.one<{ id: string }>(sql`
    insert into dream_runs (workspace_id, folder_node_id, state)
    values (${fx.kenso}, ${fx.folderId}, 'running') returning id`);
  run = { id, workspaceId: fx.kenso, folderNodeId: fx.folderId, ownerPrincipalId: null };
  fx.sent.length = 0;
  fx.provider.script([]);
  twinLookup.before = null;
});

const setDay = (day: string) => {
  fx.clock.now = new Date(`${day}T10:00:00Z`);
};
/** A memory said on `day` (its valid_from), in clients/acme unless opts say otherwise. */
const saidOn = (
  day: string,
  text: string,
  opts: { folderId?: string | null; owner?: string } = {},
) => {
  setDay(day);
  return addMemory(fx, text, opts);
};
const textOf = async (id: string) => {
  const row = await fx.one<{ text_enc: Uint8Array }>(
    sql`select text_enc from memories where id = ${id}`,
  );
  return fx.admin.transaction((tx) =>
    decryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', id, row.text_enc),
  );
};
const sourcesOf = async (id: string) =>
  (
    await fx.admin.execute<{ source_item_id: string }>(
      sql`select source_item_id from memory_evidence where memory_id = ${id} order by source_item_id`,
    )
  ).map((row) => row.source_item_id);
const vector = async (id: string, tilt: number) => {
  await fx.index({ kind: 'memory', id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id }, axisVector(7, tilt));
};
/** The verifier's yes to a rewrite below tier 4, which retires the memory only with it (task 168). */
const supported = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };

describe('rewriteTimeBound', () => {
  it("carries the folder map router's mark to the rewrite, so it stays out of the tuning (DEV-20545)", async () => {
    const id = await saidOn('2025-11-10', 'The Acme launch is planned for Monday 17 Nov 2025.');
    // The router placed it here by repository.
    await fx.admin.execute(sql`
      insert into memory_routes (memory_id, workspace_id, folder_node_id, route)
      values (${id}, ${fx.kenso}, ${fx.folderId}, 'repo')`);
    setDay('2025-11-20');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme launch was planned for 17 Nov 2025.',
        },
      },
    ]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);

    const fresh = await fx.one<{ id: string }>(
      sql`select id from memories where supersedes_id = ${id}`,
    );
    const routes = await fx.admin.execute<{ memory_id: string; route: string }>(sql`
      select memory_id, route from memory_routes
       where memory_id in (${id}, ${fresh.id}) order by memory_id`);
    // Moved, not copied: the stats count the save once.
    expect(routes).toEqual([{ memory_id: fresh.id, route: 'repo' }]);
  });

  it('tells the model the latest day the memory states, of two that passed (DEV-35567)', async () => {
    await saidOn(
      '2025-11-01',
      'We met Acme on 3 Nov 2025 and the launch is planned for 17 Nov 2025.',
    );
    setDay('2025-11-20');
    const calls = fx.provider.calls.length;
    fx.provider.script([{ answer: { rewrite: false, confirmedBy: null, text: '' } }]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);

    const asked = fx.provider.calls[calls]?.messages[0]?.content ?? '';
    expect(asked).toContain('<said>2025-11-01</said>');
    expect(asked).toContain('<passed>2025-11-17</passed>');
    expect(asked).toContain('<today>2025-11-20</today>');
  });

  // A day without a year, said and read around the turn of the year and in July (DEV-38805).
  it.each([
    ['2027-01-05', '2027-01-06', 'We met Acme on 28 December.', '<passed>2026-12-28</passed>'],
    ['2027-07-05', '2027-07-06', 'We met Acme on 28 December.', '<passed>2026-12-28</passed>'],
    [
      '2027-01-05',
      '2027-01-06',
      'The Acme offer is valid until 28 December.',
      '2026-12-28 or 2027-12-28',
    ],
    [
      '2027-01-05',
      '2027-01-06',
      'We signed Acme on 3 January and the offer is valid until 28 December.',
      '2026-12-28 or 2027-12-28',
    ],
    [
      '2027-01-05',
      '2027-01-21',
      'We met Acme on 28 December and the launch is planned for 20 January.',
      '<passed>2027-01-20</passed>',
    ],
  ])('said %s, looks on %s at "%s"', async (said, today, text, passed) => {
    const id = await saidOn(said, text);
    setDay(today);
    const calls = fx.provider.calls.length;
    fx.provider.script([{ answer: { rewrite: false, confirmedBy: null, text: '' } }]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);

    expect(fx.provider.calls.length).toBe(calls + 1);
    expect(fx.provider.calls[calls]?.messages[0]?.content).toContain(passed);
    const row = await fx.one<{ checked: boolean }>(
      sql`select time_checked_at is not null as checked from memories where id = ${id}`,
    );
    expect(row.checked).toBe(true);
  });

  it.each([
    ['2027-01-05', '2027-01-06', 'The Acme contract ends 30 September.'],
    ['2027-07-05', '2027-07-06', 'The Acme contract ends 30 September.'],
    ['2027-07-05', '2027-07-06', 'The Acme contract ends 28 January.'],
  ])('said %s, leaves alone on %s "%s", which is still ahead', async (said, today, text) => {
    await saidOn(said, text);
    setDay(today);
    const calls = fx.provider.calls.length;

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);

    expect(fx.provider.calls.length).toBe(calls);
  });

  it('rewrites a plan whose date passed as "was planned", at tier 4, waiting for the verifier', async () => {
    const id = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    const sources = await sourcesOf(id);
    setDay('2025-11-20');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme kickoff was planned for 14 Nov 2025.',
        },
      },
    ]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);

    const old = await fx.one<{ status: string; prior_status: string; valid_to: Date | null }>(
      sql`select status, prior_status, valid_to from memories where id = ${id}`,
    );
    expect(old).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(old.valid_to).not.toBeNull();
    const fresh = await fx.one<{
      id: string;
      status: string;
      valid_to: Date | null;
      source_tier: number;
      verify_state: string | null;
      author_principal_id: string;
      folder_node_id: string;
      time_checked_at: Date | null;
    }>(sql`select id, status, valid_to, source_tier, verify_state, author_principal_id,
                  folder_node_id, time_checked_at
             from memories where supersedes_id = ${id}`);
    expect(fresh).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      source_tier: 4,
      verify_state: 'waiting',
      author_principal_id: await fx.agentId(),
      folder_node_id: fx.folderId,
    });
    expect(fresh.time_checked_at).not.toBeNull();
    expect(await textOf(fresh.id)).toBe('The Acme kickoff was planned for 14 Nov 2025.');
    expect(await sourcesOf(fresh.id)).toEqual(sources);

    const [event] = await fx.admin.execute<{ resource_id: string; detail: unknown }>(sql`
      select resource_id, detail from audit_events where action = 'memory.rewrite'
       order by seq desc limit 1`);
    expect(event).toEqual({ resource_id: fresh.id, detail: { runId: run.id, supersedes: id } });

    const jobs = fx.sent.map((job) => [job.name, job.data.ownerId ?? job.data.memoryId]);
    expect(jobs).toEqual(
      expect.arrayContaining([
        ['chunk', fresh.id],
        ['chunk', id],
        ['memory-verify', fresh.id],
      ]),
    );
    expect(fx.sent.every((job) => job.committed)).toBe(true);
  });

  it("keeps each quote's tier and whether the person typed it on the rewrite (task 163)", async () => {
    const id = await saidOn('2025-11-10', 'The Acme review is planned for Friday 14 Nov 2025.');
    // Its quote is a line the person typed in the session, saved at a conversation's tier.
    await fx.admin.execute(
      sql`update memory_evidence set person_turn = true, source_tier = 3 where memory_id = ${id}`,
    );
    const [source] = await sourcesOf(id);
    setDay('2025-11-20');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme review was planned for 14 Nov 2025.',
        },
      },
    ]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);

    const fresh = await fx.one<{ id: string }>(
      sql`select id from memories where supersedes_id = ${id}`,
    );
    expect(
      await fx.admin.execute(sql`
        select source_item_id, person_turn, source_tier from memory_evidence
         where memory_id = ${fresh.id}`),
    ).toEqual([{ source_item_id: source, person_turn: true, source_tier: 3 }]);
  });

  it('rewrites as what happened when a newer memory confirms it, at the worse tier, with both sources', async () => {
    const plan = await saidOn('2025-10-20', 'Acme plans to sign the contract on 3 Nov 2025.');
    const signed = await saidOn('2025-11-04', 'Acme signed the contract on 3 Nov 2025.');
    await fx.admin.execute(sql`update memories set source_tier = 3 where id = ${plan}`);
    await fx.admin.execute(sql`update memories set source_tier = 2 where id = ${signed}`);
    await vector(plan, 0);
    await vector(signed, 0.2);
    setDay('2025-11-20');
    const calls = fx.provider.calls.length;
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: signed,
          text: 'Acme signed the contract on 3 Nov 2025, as planned.',
        },
      },
      supported, // tier 3: the verifier checks the rewrite first (task 168)
      { answer: { rewrite: false, confirmedBy: null, text: '' } }, // the signed memory reads right
    ]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);

    expect(fx.provider.calls.length - calls).toBe(3);
    expect(fx.provider.calls[calls]?.messages[0]?.content).toContain(`id="${signed}"`);
    // The rewrite against the quotes it takes: the plan's and the confirming memory's.
    const verifier = String(fx.provider.calls[calls + 1]?.messages[0]?.content);
    expect(verifier).toContain(
      '<claim>Acme signed the contract on 3 Nov 2025, as planned.</claim>',
    );
    expect(verifier).toMatch(
      /<quote>quote \d+: Acme plans to sign the contract on 3 Nov 2025\.<\/quote>/,
    );
    expect(verifier).toMatch(/<quote>quote \d+: Acme signed the contract on 3 Nov 2025\.<\/quote>/);
    const fresh = await fx.one<{ id: string; source_tier: number; verify_state: string | null }>(
      sql`select id, source_tier, verify_state from memories where supersedes_id = ${plan}`,
    );
    expect(fresh).toMatchObject({ source_tier: 3, verify_state: null });
    expect(await sourcesOf(fresh.id)).toEqual(
      [...(await sourcesOf(plan)), ...(await sourcesOf(signed))].sort(),
    );
    const kept = await fx.one<{ status: string; time_checked_at: Date | null }>(
      sql`select status, time_checked_at from memories where id = ${signed}`,
    );
    expect(kept.status).toBe('unreviewed');
    expect(kept.time_checked_at).not.toBeNull();
  });

  // S-tier task 84 (I4): an untrusted memory never raises or replaces a trusted one.
  const setTier = (id: string, tier: number) =>
    fx.admin.execute(sql`update memories set source_tier = ${tier} where id = ${id}`);
  const rewriteOf = (id: string) =>
    fx.one<{ id: string; source_tier: number; verify_state: string | null } | undefined>(
      sql`select id, source_tier, verify_state from memories where supersedes_id = ${id}`,
    );

  it('gives a rewrite confirmed by a worse memory that worse tier, waiting for the verifier', async () => {
    const plan = await saidOn('2025-10-20', 'Acme plans to sign the contract on 3 Nov 2025.');
    const signed = await saidOn('2025-11-04', 'Acme signed the contract on 3 Nov 2025.');
    await setTier(plan, 1);
    await setTier(signed, 5);
    await vector(plan, 0);
    await vector(signed, 0.2);
    setDay('2025-11-20');
    fx.provider.script([
      { answer: { rewrite: true, confirmedBy: signed, text: 'Acme signed on 3 Nov 2025.' } },
      { answer: { rewrite: false, confirmedBy: null, text: '' } },
    ]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    const fresh = await rewriteOf(plan);
    expect(fresh).toMatchObject({ source_tier: 5, verify_state: 'waiting' });
    expect(fx.sent.map((job) => [job.name, job.data.memoryId])).toContainEqual([
      'memory-verify',
      fresh?.id,
    ]);
  });

  it('takes no confirmation from a memory marked untrusted while the model answered', async () => {
    const plan = await saidOn('2025-10-20', 'Acme plans to sign the contract on 3 Nov 2025.');
    const signed = await saidOn('2025-11-04', 'Acme signed the contract on 3 Nov 2025.');
    await vector(plan, 0);
    await vector(signed, 0.2);
    setDay('2025-11-20');
    fx.provider.script([
      { answer: { rewrite: true, confirmedBy: signed, text: 'Acme signed on 3 Nov 2025.' } },
      { answer: { rewrite: false, confirmedBy: null, text: '' } },
    ]);
    const complete = fx.provider.complete.bind(fx.provider);
    const provider = {
      ...fx.provider,
      complete: (async (request, schema) => {
        await setTier(signed, 6);
        return complete(request, schema);
      }) as typeof complete,
    };

    expect(await rewriteTimeBound({ ...fx.deps, provider: () => provider }, run)).toBe(0);
    expect(await rewriteOf(plan)).toBeUndefined();
    const kept = await fx.one<{ status: string; checked: boolean }>(
      sql`select status, time_checked_at is not null as checked from memories where id = ${plan}`,
    );
    expect(kept).toEqual({ status: 'unreviewed', checked: true });
  });

  it('never shows the model a tier 6 memory as a newer one, nor takes it as the confirmation', async () => {
    const plan = await saidOn('2025-10-20', 'Acme plans to sign the contract on 3 Nov 2025.');
    const web = await saidOn(
      '2025-11-04',
      'Acme signed the contract on 3 Nov 2025 for $99 a seat.',
    );
    await setTier(plan, 1);
    await setTier(web, 6);
    await vector(plan, 0);
    await vector(web, 0.2);
    setDay('2025-11-20');
    const calls = fx.provider.calls.length;
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: web,
          text: 'Acme signed the contract on 3 Nov 2025, at $99 a seat.',
        },
      },
      { answer: { rewrite: false, confirmedBy: null, text: '' } },
    ]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    expect(fx.provider.calls[calls]?.messages[0]?.content).not.toContain(web);
    // "Happened" only with a confirming source the model was shown (D39): the web's "$99 a seat"
    // is not saved, even as an unconfirmed rewrite, and the plan stays as it was, checked.
    expect(await rewriteOf(plan)).toBeUndefined();
    const kept = await fx.one<{ status: string; valid_to: Date | null; checked: boolean }>(sql`
      select status, valid_to, time_checked_at is not null as checked from memories where id = ${plan}`);
    expect(kept).toEqual({ status: 'unreviewed', valid_to: null, checked: true });
  });

  it('shows the model no newer memory for one whose text the endpoint refused: it has no vector', async () => {
    const id = await saidOn('2025-11-10', 'The Acme demo is planned for Friday 14 Nov 2025.');
    const newer = await saidOn('2025-11-15', 'Acme moved its office.');
    await vector(id, 0);
    await vector(newer, 0.2);
    await fx.admin.execute(sql`
      update chunk_embeddings e set embedding = null from chunks c
       where c.id = e.chunk_id and c.owner_kind = 'memory' and c.owner_id = ${id}`);
    setDay('2025-11-20');
    fx.provider.script([{ answer: { rewrite: false, confirmedBy: null, text: '' } }]);
    const calls = fx.provider.calls.length;

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);

    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(JSON.stringify(fx.provider.calls.at(-1))).not.toContain('Acme moved its office.');
  });

  it('never retires a memory into a live twin with a worse tier than the rewrite', async () => {
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    const twin = await saidOn('2025-11-12', 'The Acme kickoff was planned for 14 Nov 2025.');
    const twinSources = await sourcesOf(twin);
    await setTier(plan, 1);
    await setTier(twin, 6);
    setDay('2025-11-20');
    const said = {
      rewrite: true,
      confirmedBy: null,
      text: 'The Acme kickoff was planned for 14 Nov 2025.',
    };
    fx.provider.script([{ answer: said }, { answer: said }]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    const kept = await fx.one<{ status: string; valid_to: Date | null; checked: boolean }>(sql`
      select status, valid_to, time_checked_at is not null as checked from memories where id = ${plan}`);
    expect(kept).toEqual({ status: 'unreviewed', valid_to: null, checked: true });
    expect(await sourcesOf(twin)).toEqual(twinSources);

    // A twin as trusted as the rewrite would be (tier 4) takes the plan, as before.
    await setTier(twin, 4);
    setDay('2025-11-28');
    fx.provider.script([{ answer: said }, { answer: said }]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    const retired = await fx.one<{ status: string }>(
      sql`select status from memories where id = ${plan}`,
    );
    expect(retired.status).toBe('retired');
    expect(await sourcesOf(twin)).toEqual([...twinSources, ...(await sourcesOf(plan))].sort());
  });

  // S-tier task 168 (D8): a rewrite below tier 4 is never checked after, so it is checked before.
  /** A plan at tier 3 confirmed by a newer memory at tier 2: the rewrite would be tier 3. */
  async function confirmedPlan() {
    const plan = await saidOn('2025-10-20', 'Acme plans to sign the contract on 3 Nov 2025.');
    const signed = await saidOn('2025-11-04', 'Acme signed the contract on 3 Nov 2025.');
    await setTier(plan, 3);
    await setTier(signed, 2);
    await vector(plan, 0);
    await vector(signed, 0.2);
    setDay('2025-11-20');
    return { plan, signed };
  }
  const keptChecked = (id: string) =>
    fx.one<{ status: string; valid_to: Date | null; checked: boolean }>(sql`
      select status, valid_to, time_checked_at is not null as checked from memories where id = ${id}`);

  it('keeps the memory when the verifier does not support a rewrite below tier 4, or supports it under verifyMinConfidence', async () => {
    for (const verdict of [
      { supported: false, confidence: 0.9, reason: 'not stated' },
      { supported: true, confidence: 0.5, reason: 'unsure' },
    ]) {
      const { plan, signed } = await confirmedPlan();
      const calls = fx.provider.calls.length;
      fx.provider.script([
        { answer: { rewrite: true, confirmedBy: signed, text: 'Acme signed on 3 Nov 2025.' } },
        { answer: verdict },
        { answer: { rewrite: false, confirmedBy: null, text: '' } },
      ]);

      expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
      expect(fx.provider.calls.length - calls).toBe(3);
      expect(await rewriteOf(plan)).toBeUndefined();
      expect(await keptChecked(plan)).toEqual({
        status: 'unreviewed',
        valid_to: null,
        checked: true,
      });
      await fx.admin.execute(sql`
        update memories set status = 'retired', valid_to = now() where id in (${plan}, ${signed})`);
    }
  });

  it('calls no verifier while it is uncalibrated: a rewrite below tier 4 waits, one at tier 4 goes on', async () => {
    const { plan, signed } = await confirmedPlan();
    const demo = await saidOn('2025-11-10', 'The Acme demo is planned for 12 Nov 2025.');
    setDay('2025-11-20');
    const uncalibrated: LoopDeps = {
      ...fx.deps,
      env: {
        ...fx.deps.env,
        MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map(({ verifier: _old, ...entry }) => entry),
      },
    };
    const calls = fx.provider.calls.length;
    fx.provider.script([
      { answer: { rewrite: true, confirmedBy: signed, text: 'Acme signed on 3 Nov 2025.' } },
      { answer: { rewrite: false, confirmedBy: null, text: '' } },
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme demo was planned for 12 Nov 2025.',
        },
      },
    ]);

    expect(await rewriteTimeBound(uncalibrated, run)).toBe(1);

    // Three time calls and no verifier call.
    expect(fx.provider.calls.length - calls).toBe(3);
    expect(await rewriteOf(plan)).toBeUndefined();
    expect(await keptChecked(plan)).toEqual({
      status: 'unreviewed',
      valid_to: null,
      checked: true,
    });
    expect(await rewriteOf(demo)).toMatchObject({ source_tier: 4, verify_state: 'waiting' });
  });

  // S-tier task 84 (M9): a restore after the rewrite stands; the next pass does not retire it again.
  it('skips a memory restored after its last time check', async () => {
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    setDay('2025-11-20');
    const said = {
      rewrite: true,
      confirmedBy: null,
      text: 'The Acme kickoff was planned for 14 Nov 2025.',
    };
    fx.provider.script([{ answer: said }]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    await restoreMemory(fx.ctx, fx.asA, plan);

    // A week on, nothing is due: the restore retired the rewrite (task 200), and the restored plan
    // gets no call.
    setDay('2025-11-28');
    const calls = fx.provider.calls.length;
    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    expect(fx.provider.calls.length - calls).toBe(0);
    const kept = await fx.one<{ status: string; valid_to: Date | null }>(
      sql`select status, valid_to from memories where id = ${plan}`,
    );
    expect(kept).toEqual({ status: 'unreviewed', valid_to: null });

    // A time check after the restore counts again: the restore is no longer newer than it.
    await fx.admin.execute(
      sql`update memories set time_checked_at = now() + interval '1 day' where id = ${plan}`,
    );
    setDay(new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10));
    fx.provider.script([{ answer: said }]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    const retired = await fx.one<{ status: string }>(
      sql`select status from memories where id = ${plan}`,
    );
    expect(retired.status).toBe('retired');
  });

  it('leaves a memory a person forgot and restored while the model answered', async () => {
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    setDay('2025-11-20');
    const said = {
      rewrite: true,
      confirmedBy: null,
      text: 'The Acme kickoff was planned for 14 Nov 2025.',
    };
    fx.provider.script([{ answer: said }]);
    const complete = fx.provider.complete.bind(fx.provider);
    const provider = {
      ...fx.provider,
      complete: (async (request, schema) => {
        await forget(fx.ctx, fx.asA, { id: plan, reason: 'Not sure this is right' });
        await restoreMemory(fx.ctx, fx.asA, plan);
        return complete(request, schema);
      }) as typeof complete,
    };

    expect(await rewriteTimeBound({ ...fx.deps, provider: () => provider }, run)).toBe(0);
    expect(await rewriteOf(plan)).toBeUndefined();
    const kept = await fx.one<{ status: string; valid_to: Date | null }>(
      sql`select status, valid_to from memories where id = ${plan}`,
    );
    expect(kept).toEqual({ status: 'unreviewed', valid_to: null });
  });

  it('calls nothing for a future date, no date or another place, and marks only its own place checked', async () => {
    const ahead = await saidOn('2025-11-10', 'Acme renews on 1 Mar 2026.');
    const none = await saidOn('2025-11-10', 'Acme prefers email over calls.');
    const mine = await saidOn('2025-11-01', 'My review was due on 5 Nov 2025.', {
      folderId: null,
      owner: fx.a,
    });
    setDay('2025-11-20');
    const calls = fx.provider.calls.length;

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);

    expect(fx.provider.calls.length).toBe(calls);
    const rows = await fx.admin.execute<{ id: string; status: string; checked: boolean }>(sql`
      select id, status, time_checked_at is not null as checked from memories
       where id in (${ahead}, ${none}, ${mine})`);
    const byId = Object.fromEntries(rows.map((row) => [row.id, [row.status, row.checked]]));
    expect(byId).toEqual({
      [ahead]: ['unreviewed', true],
      [none]: ['unreviewed', true],
      [mine]: ['unreviewed', false],
    });
  });

  it('marks a memory checked when the answer cannot be used, and rewrites nothing', async () => {
    const id = await saidOn('2025-11-10', 'The Acme demo is tomorrow.');
    setDay('2025-11-20');
    fx.provider.script([{ text: 'not json' }]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    const row = await fx.one<{ status: string; checked: boolean }>(
      sql`select status, time_checked_at is not null as checked from memories where id = ${id}`,
    );
    expect(row).toEqual({ status: 'unreviewed', checked: true });
  });

  it('skips a memory checked in the last 7 days', async () => {
    const id = await saidOn('2025-11-10', 'The Acme review is on 12 Nov 2025.');
    setDay('2025-11-20');
    await fx.admin.execute(
      sql`update memories set time_checked_at = '2025-11-17T00:00:00Z' where id = ${id}`,
    );
    const calls = fx.provider.calls.length;
    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    expect(fx.provider.calls.length).toBe(calls);
  });

  // S-tier task 111: a rewrite into what a person forgot would make it live again, and with its
  // dedupe key live, the forget would stop counting everywhere.
  it('never rewrites a memory into a statement a person forgot in its place: only marks it checked', async () => {
    const words = 'The Acme kickoff happened on 14 Nov 2025.';
    const gone = await saidOn('2025-11-10', words);
    await fx.index({ kind: 'memory', id: gone });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: gone }, axisVector(700));
    await forget(fx.ctx, fx.asA, { id: gone, reason: 'Not what happened' });
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    setDay('2025-11-20');
    const said = { rewrite: true, confirmedBy: null, text: words };
    const place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
    const stillForgotten = (vector: number[]) =>
      withLoop(fx.deps.db, fx.kenso, (tx) =>
        isForgotten(tx, fx.deps, fx.kenso, place, { vector, modelId: 'fake' }, words),
      );
    expect(await stillForgotten(axisVector(700))).toBe(true);

    // The rewrite embeds to the forgotten vector; then the embedder is down and the key holds.
    fx.vectors.set(words, axisVector(700));
    const down: LoopDeps = {
      ...fx.deps,
      embedder: async () => ({
        modelId: 'fake',
        embed: () => Promise.reject(new Error('the embedder is down')),
      }),
    };
    for (const deps of [fx.deps, down]) {
      fx.provider.script([{ answer: said }]);
      expect(await rewriteTimeBound(deps, run)).toBe(0);
      const kept = await fx.one<{ status: string; valid_to: Date | null; checked: boolean }>(sql`
        select status, valid_to, time_checked_at is not null as checked from memories where id = ${plan}`);
      expect(kept).toEqual({ status: 'unreviewed', valid_to: null, checked: true });
      expect(await textOf(plan)).toBe('The Acme kickoff is planned for Friday 14 Nov 2025.');
      const live = await fx.admin.execute<{ id: string }>(
        sql`select id from memories where workspace_id = ${fx.kenso} and valid_to is null`,
      );
      expect(live.map((row) => row.id)).toEqual([plan]);
      expect(await stillForgotten(axisVector(700))).toBe(true);
      await fx.admin.execute(sql`update memories set time_checked_at = null where id = ${plan}`);
    }
  });

  // The live twin that lifts a forget can be forgotten while the step runs: the step reads the twin
  // first and checks the forget after, as remember does, so the forgotten words never come back.
  it('never writes back a statement whose live twin a person forgot while the step ran', async () => {
    const words = 'The Acme kickoff happened on 14 Nov 2025.';
    const twin = await saidOn('2025-11-10', words);
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    setDay('2025-11-20');
    // The twin was checked this week, so the plan is the step's only memory.
    await fx.admin.execute(
      sql`update memories set time_checked_at = '2025-11-17T00:00:00Z' where id = ${twin}`,
    );
    fx.provider.script([{ answer: { rewrite: true, confirmedBy: null, text: words } }]);
    twinLookup.before = () => forget(fx.ctx, fx.asA, { id: twin, reason: 'Not what happened' });

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    expect(twinLookup.before).toBeNull();
    const kept = await fx.one<{ status: string; valid_to: Date | null; checked: boolean }>(sql`
      select status, valid_to, time_checked_at is not null as checked from memories where id = ${plan}`);
    expect(kept).toEqual({ status: 'unreviewed', valid_to: null, checked: true });
    const live = await fx.admin.execute<{ id: string }>(
      sql`select id from memories where workspace_id = ${fx.kenso} and valid_to is null`,
    );
    expect(live.map((row) => row.id)).toEqual([plan]);
    const place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
    const forgotten = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(tx, fx.deps, fx.kenso, place, null, words),
    );
    expect(forgotten).toBe(true);
  });

  // Task 158: the model is shown related memories, so a rewrite can copy a term an erasure is taking
  // out of them, after the erasure's memory pass went past the rewrite's new id.
  it('never writes a rewrite that holds the term of an erasure not yet ended, and the erasure cannot end while one writes', async () => {
    /** An erasure of `term` asked by a@test, in `state`, its term encrypted as the request does. */
    const erasure = async (term: string, state: 'queued' | 'running') => {
      const id = randomUUID();
      const termEnc = await fx.admin.transaction(async (tx) =>
        Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, term)),
      );
      await fx.admin.execute(sql`
        insert into erasures (id, workspace_id, requested_by, term_kind, term_enc, state)
        values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${termEnc}, ${state})`);
      return id;
    };
    const unchecked = (id: string) =>
      fx.one<{ status: string; valid_to: Date | null; unchecked: boolean }>(sql`
        select status, valid_to, time_checked_at is null as unchecked from memories where id = ${id}`);
    const rewrites = (id: string) =>
      fx.admin.execute<{ id: string }>(sql`select id from memories where supersedes_id = ${id}`);
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    const related = await saidOn('2025-11-12', 'Initech runs the Acme kickoff on 14 Nov 2025.');
    await vector(plan, 0);
    await vector(related, 0.2);
    // The related memory was checked this week, so the plan is the step's only memory.
    await fx.admin.execute(
      sql`update memories set time_checked_at = '2025-11-17T00:00:00Z' where id = ${related}`,
    );
    setDay('2025-11-20');
    const copied = {
      rewrite: true,
      confirmedBy: null,
      text: 'The Acme kickoff Initech ran was planned for 14 Nov 2025.',
    };

    // An erasure of Initech is running: the rewrite that copies it is not written.
    const initech = await erasure('Initech', 'running');
    const calls = fx.provider.calls.length;
    fx.provider.script([{ answer: copied }]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    expect(fx.provider.calls[calls]?.messages[0]?.content).toContain('Initech runs the Acme');
    expect(await unchecked(plan)).toEqual({
      status: 'unreviewed',
      valid_to: null,
      unchecked: true,
    });
    expect(await rewrites(plan)).toEqual([]);

    // Once it ended (finish_erasure clears the term), the next pass writes the same rewrite.
    await fx.admin.execute(
      sql`update erasures set state = 'done', term_enc = null, finished_at = now() where id = ${initech}`,
    );
    fx.provider.script([{ answer: copied }]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    const [fresh] = await rewrites(plan);
    expect(await textOf(String(fresh?.id))).toBe(copied.text);

    // A queued erasure of another term: a rewrite without it is written, and the erasure's end
    // (its row for update, as finish takes it) cannot take the row until that rewrite commits.
    const globex = await erasure('Globex', 'queued');
    const launch = await saidOn('2025-11-10', 'The Acme launch is planned for 18 Nov 2025.');
    setDay('2025-11-20');
    const endNow = () =>
      fx.admin
        .transaction((tx) =>
          tx.execute(sql`select 1 from erasures where id = ${globex} for update nowait`),
        )
        .then(
          () => 'ended',
          (error: unknown) => pgErrorCode(error),
        );
    let during: string | undefined;
    twinLookup.before = async () => {
      during = await endNow();
    };
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme launch was planned for 18 Nov 2025.',
        },
      },
    ]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    expect(during).toBe('55P03'); // lock_not_available
    expect(await endNow()).toBe('ended');
    expect(await rewrites(launch)).toHaveLength(1);
  });

  // Task 207, as task 204 for loop drafts: an erasure that runs and ends during the model call
  // took its term with it, so the check of the erasures not yet ended no longer sees it.
  it('never writes a rewrite read before an erasure that ended while the model answered; the next pass rewrites it', async () => {
    const plan = await saidOn('2025-11-10', 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    const related = await saidOn('2025-11-12', 'Initech runs the Acme kickoff on 14 Nov 2025.');
    await vector(plan, 0);
    await vector(related, 0.2);
    await fx.admin.execute(
      sql`update memories set time_checked_at = '2025-11-17T00:00:00Z' where id = ${related}`,
    );
    setDay('2025-11-20');
    /** An erasure of Initech asked by a@test, run to its end as the erasure job runs it. */
    const eraseInitech = async () => {
      const id = randomUUID();
      const termEnc = await fx.admin.transaction(async (tx) =>
        Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, 'Initech')),
      );
      await fx.admin.execute(sql`
        insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
        values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${termEnc})`);
      await runErasure(
        { db: fx.worker, keys: fx.keys, env: fx.deps.env },
        { workspaceId: fx.kenso, erasureId: id },
      );
      return id;
    };
    const complete = fx.provider.complete.bind(fx.provider);
    let erasureId = '';
    // The model was shown the related memory, naming Initech; the erasure runs and ends while it
    // answers, so its answer copies the term after every memory that held it is gone.
    const during: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...fx.provider,
        complete: async (request, schema) => {
          erasureId = await eraseInitech();
          return complete(request, schema);
        },
      }),
    };
    const calls = fx.provider.calls.length;
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme kickoff Initech ran was planned for 14 Nov 2025.',
        },
      },
    ]);
    expect(await rewriteTimeBound(during, run)).toBe(0);
    expect(fx.provider.calls[calls]?.messages[0]?.content).toContain('Initech runs the Acme');
    expect(
      await fx.one<{ state: string; term_gone: boolean }>(
        sql`select state, term_enc is null as term_gone from erasures where id = ${erasureId}`,
      ),
    ).toEqual({ state: 'done', term_gone: true });
    // Not checked: the next pass reads the plan again, with no Initech left to show the model.
    expect(
      await fx.one<{ status: string; valid_to: Date | null; unchecked: boolean }>(sql`
        select status, valid_to, time_checked_at is null as unchecked from memories where id = ${plan}`),
    ).toEqual({ status: 'unreviewed', valid_to: null, unchecked: true });
    expect(await fx.sql`select id from memories where supersedes_id = ${plan}`).toEqual([]);
    const all = await fx.admin.execute<{ id: string }>(
      sql`select id from memories where workspace_id = ${fx.kenso}`,
    );
    for (const { id } of all) expect(await textOf(id)).not.toContain('Initech');

    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme kickoff was planned for 14 Nov 2025.',
        },
      },
    ]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    const [fresh] = await fx.sql`select id from memories where supersedes_id = ${plan}`;
    expect(await textOf(String(fresh?.id))).toBe('The Acme kickoff was planned for 14 Nov 2025.');
  });

  // Last: endpoint trouble marks the fake endpoint as failing for the rest of the file.
  it('stops at a LoopWait and leaves the memory for the next pass', async () => {
    const id = await saidOn('2025-11-10', 'The Acme launch is planned for 14 Nov 2025.');
    setDay('2025-11-20');
    fx.provider.script([{ fail: 'server' }]);

    expect(await rewriteTimeBound(fx.deps, run)).toBe(0);
    const row = await fx.one<{ status: string; checked: boolean }>(
      sql`select status, time_checked_at is not null as checked from memories where id = ${id}`,
    );
    expect(row).toEqual({ status: 'unreviewed', checked: false });
  });
});
