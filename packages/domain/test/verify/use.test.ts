// S-tier task 16: verify on use (D40).
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { remember } from '../../src/memories/remember.ts';
import { search } from '../../src/search/search.ts';
import type { ConfidenceFactors, LoopDeps } from '../../src/types.ts';
import { verifyMemory } from '../../src/verify/memory.ts';
import { markVerifyOnUse } from '../../src/verify/use.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addFile, addMemory } from '../loop/propose-helpers.ts';

// Task 27 fills rankResults. Until then, this stands in for the one thing it promises
// markVerifyOnUse: the factors of each memory, from task 05's loadFactors.
vi.mock('../../src/salience/rank.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/salience/rank.ts')>();
  const { loadFactors } = await import('../../src/salience/factors.ts');
  return {
    ...real,
    rankResults: async (...args: Parameters<typeof real.rankResults>) => {
      const ranked = await real.rankResults(...args);
      const memories = ranked.filter((item) => item.kind === 'memory');
      const factors = await loadFactors(
        args[0],
        memories.map((item) => ({ kind: 'memory' as const, id: item.id })),
      );
      return ranked.map((item) =>
        item.kind === 'memory' ? { ...item, factors: factors.get(`memory:${item.id}`) } : item,
      );
    },
  };
});

const DAY = 86_400_000;
let fx: LoopFixture;
let asAgent: Caller;
let axis = 200;
const nextAxis = () => (axis += 3);

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  asAgent = testCaller({
    principalId: id,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
  });
});
afterAll(() => fx?.close());

/** An agent's save in clients/acme, `days` old, with its state and when it was last checked. */
const oldSave = async (
  text: string,
  days: number,
  checked: { state: string | null; daysAgo: number | null } = { state: null, daysAgo: null },
  vector: number[] = axisVector(nextAxis()),
) => {
  fx.vectors.set(text, vector);
  const { memory } = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
  await fx.admin.execute(sql`
    update memories set created_at = now() - make_interval(days => ${days}),
      verify_state = ${checked.state},
      verified_at = case when ${checked.daysAgo}::int is null then null
                         else now() - make_interval(days => ${checked.daysAgo}::int) end
    where id = ${memory.id}`);
  return memory.id;
};
const factors = (over: Partial<ConfidenceFactors>): ConfidenceFactors => ({
  kind: 'memory',
  tier: 4,
  corroboration: 1,
  verifyState: null,
  verifierConfidence: null,
  uses: 0,
  lastUsedAt: null,
  createdAt: new Date(Date.now() - 40 * DAY),
  reach: 0,
  wrong: 0,
  overdue: false,
  contradicted: false,
  ...over,
});
const mark = (items: { id: string; factors: ConfidenceFactors }[]) =>
  withPrincipal(fx.ctx.db, fx.asA, (tx) =>
    markVerifyOnUse(fx.ctx, tx, fx.kenso, items, new Date()),
  );
/** A file in clients/acme whose one chunk has `vector`: a passage for a memory near it. */
const fileNear = async (path: string, body: string, vector: number[]) => {
  await addFile(fx, path, body);
  const { id } = await fx.one<{ id: string }>(sql`
    select v.id from file_versions v join nodes n on n.id = v.node_id
    where n.path = ${path} and n.deleted_at is null and v.version = 1`);
  await fx.index({ kind: 'file_version', id }, vector);
};
// A raw read answers a timestamptz as text (drizzle's postgres-js driver).
const row = (id: string) =>
  fx.one<{
    verify_state: string | null;
    verified_at: string | null;
    verifier_confidence: number | null;
  }>(sql`select verify_state, verified_at, verifier_confidence from memories where id = ${id}`);

describe('markVerifyOnUse', () => {
  it('flags an old single-source memory of tier 4 or higher that was not checked in 30 days', async () => {
    const never = await oldSave('Quillfen asked for weekly reports.', 40);
    const stale = await oldSave('Quillfen pays in euros.', 90, { state: 'supported', daysAgo: 45 });
    const fresh = await oldSave('Quillfen has two buyers.', 90, {
      state: 'supported',
      daysAgo: 10,
    });
    const young = await oldSave('Quillfen opened a new orchard.', 29);
    const flagged = await mark([
      { id: never, factors: factors({}) },
      { id: stale, factors: factors({ tier: 6 }) },
      { id: fresh, factors: factors({}) },
      { id: young, factors: factors({ createdAt: new Date(Date.now() - 29 * DAY) }) },
      { id: never, factors: factors({ tier: 3 }) },
    ]);
    expect([...flagged].sort()).toEqual([never, stale].sort());
    expect(await mark([{ id: never, factors: factors({ corroboration: 2 }) }])).toEqual(new Set());
    expect(await mark([{ id: never, factors: factors({ kind: 'file' }) }])).toEqual(new Set());
    expect(await mark([])).toEqual(new Set());
  });

  it('skips a memory with no tier yet, which loadFactors reads as tier 4', async () => {
    const untiered = await oldSave('Quillfen asked for a quarterly review.', 40);
    await fx.admin.execute(sql`update memories set source_tier = null where id = ${untiered}`);
    expect(await mark([{ id: untiered, factors: factors({}) }])).toEqual(new Set());
  });

  it('looks only in the workspace it is given, not only through row-level security', async () => {
    const never = await oldSave('Quillfen asked for a monthly call.', 40);
    const items = [{ id: never, factors: factors({}) }];
    // The owner role bypasses row-level security: only the query's own filter keeps kenso out.
    const asOwner = (workspaceId: string) =>
      fx.admin.transaction((tx) => markVerifyOnUse(fx.ctx, tx, workspaceId, items, new Date()));
    expect(await asOwner(fx.other)).toEqual(new Set());
    expect(await asOwner(fx.kenso)).toEqual(new Set([never]));
  });
});

describe('search', () => {
  it('gives an old single-source agent memory verify: true and queues the verifier after the commit', async () => {
    const old = await oldSave('Orchard sensors for Quillfen report hourly.', 40);
    const checked = await oldSave('Orchard sensors for Quillfen run on batteries.', 40, {
      state: 'supported',
      daysAgo: 10,
    });
    for (const id of [old, checked]) await fx.index({ kind: 'memory', id });
    fx.sent.length = 0;
    const { data } = await search(fx.ctx, fx.asA, {
      query: 'orchard sensors quillfen',
      kinds: ['memory'],
      mode: 'words',
    });
    const byId = new Map(data.map((result) => [result.id, result]));
    expect(byId.get(old)?.verify).toBe(true);
    expect(byId.get(checked)?.verify).toBeFalsy();
    const queued = fx.sent.filter((job) => job.name === 'memory-verify');
    expect(queued.map((job) => job.data.memoryId)).toEqual([old]);
  });
});

describe('the re-check', () => {
  it('re-checks a memory last checked more than 30 days ago, and one never queued', async () => {
    const a = nextAxis();
    const stale = await oldSave(
      'Quillfen renews every April.',
      90,
      { state: 'supported', daysAgo: 45 },
      axisVector(a),
    );
    await fileNear(
      `clients/acme/renewal-${a}.md`,
      '# Renewal\nQuillfen renews every October now.',
      axisVector(a, 0.5),
    );
    fx.provider.script([
      { answer: { supported: false, confidence: 0.9, reason: 'The file says October.' } },
    ]);
    await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: stale });
    const after = await row(stale);
    expect(after.verify_state).toBe('unsupported');
    expect(Date.now() - new Date(after.verified_at as string).getTime()).toBeLessThan(DAY);

    const never = await oldSave('Pellwick once sold to Corrowby.', 40);
    const calls = fx.provider.calls.length;
    await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: never });
    expect(fx.provider.calls).toHaveLength(calls); // nothing near: no call
    expect(await row(never)).toMatchObject({ verify_state: 'no_evidence' });
  });

  it('leaves alone a memory checked within 30 days, one of tier 1 to 3, and a supported one at the cap', async () => {
    const recent = await oldSave('Quillfen likes short emails.', 90, {
      state: 'supported',
      daysAgo: 10,
    });
    const loop = await addMemory(fx, 'Quillfen moved to a yearly plan.');
    await fx.admin.execute(sql`
      update memories set source_tier = 3, created_at = now() - interval '90 days' where id = ${loop}`);
    const c = nextAxis();
    const capped = await oldSave(
      'Quillfen pays on the first of the month.',
      90,
      { state: 'supported', daysAgo: 45 },
      axisVector(c),
    );
    await fileNear(
      `clients/acme/payday-${c}.md`,
      '# Payments\nQuillfen pays on the first.',
      axisVector(c, 0.5),
    );
    const calls = fx.provider.calls.length;
    await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: recent });
    await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: loop });
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`,
    );
    try {
      await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: capped });
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`,
      );
    }
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(recent)).toMatchObject({ verify_state: 'supported' });
    expect(await row(loop)).toMatchObject({ verify_state: null });
    // At the cap the check waits before it reads the memory: left as it was.
    expect(await row(capped)).toMatchObject({ verify_state: 'supported' });
  });

  it('keeps the state and confidence of a checked memory when the re-check settles nothing, and renews the check (D40)', async () => {
    // Nothing near any more, an unsure answer (the passages near it now say nothing about it), and
    // a wrong answer: none is new evidence, so none demotes a supported memory to no_evidence.
    const nothingNear = await oldSave('Quillfen buys sensors in packs of ten.', 90, {
      state: 'supported',
      daysAgo: 45,
    });
    const answers = [
      { answer: { supported: false, confidence: 0, reason: 'The file says nothing about it.' } },
      { answer: { items: [] } },
    ];
    /** A supported memory last checked 45 days ago, with a file near it that says nothing about it. */
    const nearSilentFile = async () => {
      const c = nextAxis();
      const id = await oldSave(
        `Quillfen renews its sensor plan in June (${c}).`,
        90,
        { state: 'supported', daysAgo: 45 },
        axisVector(c),
      );
      await fileNear(
        `clients/acme/plan-${c}.md`,
        '# Plan\nQuillfen asked about the sensor plan.',
        axisVector(c, 0.5),
      );
      return id;
    };
    const ids = [nothingNear, await nearSilentFile(), await nearSilentFile()];
    await fx.admin.execute(
      sql`update memories set verifier_confidence = 0.8 where id = any(${`{${ids.join(',')}}`}::uuid[])`,
    );
    fx.provider.script(answers); // in the order the two are checked below
    const calls = fx.provider.calls.length;
    for (const id of ids) await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: id });
    expect(fx.provider.calls).toHaveLength(calls + 2); // none for the memory with nothing near
    for (const id of ids) {
      const after = await row(id);
      expect(after.verify_state).toBe('supported');
      expect(after.verifier_confidence).toBeCloseTo(0.8, 5);
      expect(Date.now() - new Date(after.verified_at as string).getTime()).toBeLessThan(DAY);
    }
  });

  it('at the cap makes no embedding call, however often search queues a flagged memory', async () => {
    const c = nextAxis();
    const flagged = await oldSave(
      'Quillfen orders new sensors each spring.',
      90,
      { state: 'supported', daysAgo: 45 },
      axisVector(c),
    );
    await fileNear(
      `clients/acme/orders-${c}.md`,
      '# Orders\nQuillfen orders new sensors in spring.',
      axisVector(c, 0.5),
    );
    let embeds = 0;
    const counting: LoopDeps = {
      ...fx.deps,
      embedder: async (workspaceId) => {
        const embedder = await fx.deps.embedder(workspaceId);
        return {
          ...embedder,
          embed: async (text, kind) => {
            embeds += 1;
            return embedder.embed(text, kind);
          },
        };
      },
    };
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`,
    );
    const calls = fx.provider.calls.length;
    try {
      for (let search = 0; search < 3; search += 1) {
        await verifyMemory(counting, { workspaceId: fx.kenso, memoryId: flagged });
      }
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`,
      );
    }
    expect(embeds).toBe(0);
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(flagged)).toMatchObject({ verify_state: 'supported' });
    // Under the cap the same job embeds and checks it.
    fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'Spring.' } }]);
    await verifyMemory(counting, { workspaceId: fx.kenso, memoryId: flagged });
    expect(embeds).toBe(1);
    expect(fx.provider.calls).toHaveLength(calls + 1);
  });
});
