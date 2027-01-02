// DEV-20542, review items 1 and 6: a caller that reads a memory's folder, waits on something slow
// (a model, an embedding, the verifier) and then writes by the folder it read must not write into
// the folder the memory left when a move lands in between. Each test holds the memory's row while
// the caller runs, so the caller reaches its row lock first; then it moves the memory (folder and
// key, as moveMemories writes them) and lets the caller go on: the order in which a real move can
// overtake it.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let elsewhere: string; // an open folder the memories move to

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  elsewhere = (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, 'folder', 'elsewhere', 'elsewhere', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'direct')
      returning id`)
  ).id;
}, 120_000);
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
  fx.provider.script([]);
});

/**
 * Holds the memory's row while `run` goes on, then moves the memory to `to` once `run` waits for
 * a lock in this test's database, and answers what `run` answered (or threw).
 */
async function overtaken<T>(
  id: string,
  text: string,
  to: string,
  run: () => Promise<T>,
): Promise<{ value?: T; error?: unknown }> {
  const key = await fx.admin.transaction((tx) =>
    dedupeKey(tx, fx.ctx, fx.kenso, memoryScope(to, null), text),
  );
  let holding = () => {};
  const held = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let go = () => {};
  const moved = new Promise<void>((resolve) => {
    go = resolve;
  });
  const mover = fx.admin.transaction(async (tx) => {
    await tx.execute(sql`select id from memories where id = ${id} for update`);
    holding();
    await moved;
    await tx.execute(sql`
      update memories set folder_node_id = ${to}, owner_principal_id = null, dedupe_key = ${key}
       where id = ${id}`);
  });
  await held;
  const ran = run().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  for (let tries = 0; tries < 400; tries++) {
    const [waiting] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`);
    if ((waiting?.n ?? 0) > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  go();
  await mover;
  return ran;
}

const liveIn = (folderId: string) =>
  fx.admin.execute<{ id: string }>(sql`
    select id from memories
     where workspace_id = ${fx.kenso} and folder_node_id = ${folderId}
       and status in ('unreviewed', 'accepted') and valid_to is null`);

describe("the dream pass's time step", () => {
  it('rewrites nothing in the folder a memory left while the model answered', async () => {
    fx.clock.now = new Date('2025-11-10T10:00:00Z');
    const text = 'The Initech kickoff is planned for Friday 14 Nov 2025.';
    const id = await addMemory(fx, text);
    const others = (await liveIn(fx.folderId)).map((row) => row.id).filter((one) => one !== id);
    const { id: runId } = await fx.one<{ id: string }>(sql`
      insert into dream_runs (workspace_id, folder_node_id, state)
      values (${fx.kenso}, ${fx.folderId}, 'running') returning id`);
    const run: DreamRun = {
      id: runId,
      workspaceId: fx.kenso,
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
    };
    fx.clock.now = new Date('2025-11-20T10:00:00Z');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Initech kickoff was planned for 14 Nov 2025.',
        },
      },
    ]);

    const { value, error } = await overtaken(id, text, elsewhere, () =>
      rewriteTimeBound(fx.deps, run),
    );

    expect(error).toBeUndefined();
    expect(value).toBe(0);
    // The memory is live where it went, and nothing new is live where it was.
    expect(
      await fx.one(sql`
        select folder_node_id, status, valid_to is null as open from memories where id = ${id}`),
    ).toEqual({ folder_node_id: elsewhere, status: 'unreviewed', open: true });
    expect((await liveIn(fx.folderId)).map((row) => row.id).sort()).toEqual(others.sort());
    expect(
      await fx.admin.execute(sql`select id from memories where supersedes_id = ${id}`),
    ).toEqual([]);
  });
});

describe("the dream pass's time step, when the confirming memory moves", () => {
  it("copies nothing from a confirming memory that left the run's folder while the model answered", async () => {
    // Only these two are live in kenso: nothing else is due.
    await fx.admin.execute(sql`
      update memories set status = 'retired', valid_to = now()
       where workspace_id = ${fx.kenso} and valid_to is null`);
    fx.clock.now = new Date('2025-10-20T10:00:00Z');
    const plan = await addMemory(fx, 'Umbrella plans to sign the lease on 3 Nov 2025.');
    fx.clock.now = new Date('2025-11-04T10:00:00Z');
    const signedText = 'Umbrella signed the lease on 3 Nov 2025.';
    const signed = await addMemory(fx, signedText);
    for (const [id, tilt] of [
      [plan, 0],
      [signed, 0.2],
    ] as const) {
      await fx.index({ kind: 'memory', id });
      await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id }, axisVector(7, tilt));
    }
    const { id: runId } = await fx.one<{ id: string }>(sql`
      insert into dream_runs (workspace_id, folder_node_id, state)
      values (${fx.kenso}, ${fx.folderId}, 'running') returning id`);
    const run: DreamRun = {
      id: runId,
      workspaceId: fx.kenso,
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
    };
    fx.clock.now = new Date('2025-11-20T10:00:00Z');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: signed,
          text: 'Umbrella signed the lease on 3 Nov 2025, as planned.',
        },
      },
      { answer: { rewrite: false, confirmedBy: null, text: '' } }, // the signed memory reads right
    ]);

    // The confirming memory is filed elsewhere while the step waits for it.
    const { value, error } = await overtaken(signed, signedText, elsewhere, () =>
      rewriteTimeBound(fx.deps, run),
    );

    expect(error).toBeUndefined();
    expect(value).toBe(0);
    // Nothing in clients/acme restates it or holds its quotes; the plan waits, unchecked, for the
    // next pass, which reads it without the memory that left.
    expect(
      await fx.admin.execute(sql`select id from memories where supersedes_id = ${plan}`),
    ).toEqual([]);
    expect((await liveIn(fx.folderId)).map((row) => row.id)).toEqual([plan]);
    expect(await fx.one(sql`select time_checked_at from memories where id = ${plan}`)).toEqual({
      time_checked_at: null,
    });
  });
});

describe("remember's duplicate check", () => {
  it("adds no quote to a near duplicate that left the save's folder before its lock", async () => {
    const vector = axisVector(17);
    // Each text embeds to the same vector: two wordings of one statement.
    const embedding: Ctx = {
      ...fx.ctx,
      embed: async () => ({ embedding: vector, modelId: 'fake' }),
    };
    const twinText = 'Initech pays its invoices by bank transfer';
    const { memory: twin } = await remember(embedding, fx.asA, {
      text: twinText,
      folder: 'clients/acme',
    });
    await fx.index({ kind: 'memory', id: twin.id }, vector);
    const quotesBefore = await fx.admin.execute(
      sql`select id from memory_evidence where memory_id = ${twin.id}`,
    );

    const { value, error } = await overtaken(twin.id, twinText, elsewhere, () =>
      remember(embedding, fx.asB, {
        text: 'Initech always pays invoices by bank transfer',
        folder: 'clients/acme',
      }),
    );

    // Sent again, the save is read as things are then: no twin in its folder any more.
    expect(value).toBeUndefined();
    expect((error as { code?: string }).code).toBe('conflict');
    expect(
      await fx.admin.execute(sql`select id from memory_evidence where memory_id = ${twin.id}`),
    ).toEqual(quotesBefore);
    expect(await fx.one(sql`select folder_node_id from memories where id = ${twin.id}`)).toEqual({
      folder_node_id: elsewhere,
    });
  });
});
