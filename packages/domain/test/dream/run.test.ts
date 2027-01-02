// One dream run (S-tier D12): claimed once, the steps in order, the counts and the dream.run event.
import { LoopNotReady, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runDream } from '../../src/dream/run.ts';
import { linkDuplicates } from '../../src/dream/steps/links.ts';
import { after as afterPoint, resumePoint } from '../../src/dream/steps/resume.ts';
import type { DreamStep } from '../../src/dream/steps.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { LoopWait } from '../../src/models/errors.ts';
import { createFolder } from '../../src/tree/folders.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';
import { memoryAt } from '../loop/vectors.ts';

let fx: LoopFixture;
let runId = '';
let memoryIds: string[] = [];

beforeAll(async () => {
  fx = await loopFixture();
  memoryIds = [
    await addMemory(fx, 'Acme renews in April.'),
    await addMemory(fx, 'Acme pays yearly.'),
    await addMemory(fx, 'Acme has 40 seats.'),
  ];
});
afterAll(() => fx?.close());

beforeEach(async () => {
  await fx.admin.execute(sql`
    update memories set status = 'unreviewed', valid_to = null
     where id = any(${`{${memoryIds.join(',')}}`}::uuid[])`);
  runId = (
    await fx.one<{ id: string }>(sql`
      insert into dream_runs (workspace_id, folder_node_id) values (${fx.kenso}, ${fx.folderId})
      returning id`)
  ).id;
});

const row = () =>
  fx.one<Record<string, unknown>>(sql`select * from dream_runs where id = ${runId}`);
const job = () => ({ workspaceId: fx.kenso, runId });
/** The detail of each dream.run event of the run. */
const runEvents = async () =>
  (
    await fx.admin.execute<{ detail: Record<string, unknown> }>(
      sql`select detail from audit_events where action = 'dream.run' and resource_id = ${runId}`,
    )
  ).map((event) => event.detail);

/** A step that archives one of the place's memories, as task 40's step would, and says 1. */
const archiveOne: DreamStep = async () => {
  await fx.admin.execute(sql`
    update memories set status = 'archived', archived_at = now(), prior_status = status
     where id = ${memoryIds[0]}`);
  return 1;
};

describe('runDream', () => {
  it('runs the steps in order and writes their counts and dream.run, and counts no memories', async () => {
    // Kept and checked after the run: an expect inside a step would be caught by runDream.
    const order: string[] = [];
    const seen: unknown[] = [];
    const step =
      (name: string, n: number): DreamStep =>
      async (_deps, run) => {
        order.push(name);
        seen.push(run);
        return n;
      };
    await runDream(fx.deps, job(), [
      ['mergeDuplicates', step('merge', 2)],
      ['linkDuplicates', step('links', 1)],
      ['settleContradictions', step('contradictions', 4)],
      ['rewriteTimeBound', step('time', 3)],
      ['archiveUnused', archiveOne],
    ]);

    expect(order).toEqual(['merge', 'links', 'contradictions', 'time']);
    expect(seen[0]).toEqual({
      id: runId,
      workspaceId: fx.kenso,
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
    });
    const done = await row();
    expect(done).toMatchObject({
      state: 'done',
      memories_before: null,
      memories_after: null,
      merged: 2,
      linked: 1,
      settled: 4,
      rewritten: 3,
      archived: 1,
    });
    expect(done.started_at).not.toBeNull();
    expect(done.finished_at).not.toBeNull();
    const [event] = await fx.admin.execute<{
      actor_principal_id: string;
      resource_kind: string;
      resource_id: string;
      detail: unknown;
    }>(sql`select actor_principal_id, resource_kind, resource_id, detail from audit_events
           where action = 'dream.run' and resource_id = ${runId}`);
    expect(event).toEqual({
      actor_principal_id: await fx.agentId(),
      resource_kind: 'dream_run',
      resource_id: runId,
      detail: { runId, merged: 2, linked: 1, archived: 1, rewritten: 3, settled: 4 },
    });
  });

  it('runs a row once: a second job for it runs nothing', async () => {
    let calls = 0;
    const count: DreamStep = async () => {
      calls += 1;
      return 0;
    };
    await runDream(fx.deps, job(), [['mergeDuplicates', count]]);
    await runDream(fx.deps, job(), [['mergeDuplicates', count]]);
    expect(calls).toBe(1);
    const events = await fx.admin.execute(
      sql`select 1 from audit_events where action = 'dream.run' and resource_id = ${runId}`,
    );
    expect(events).toHaveLength(1);
  });

  it('a step that throws fails the run, and the next steps still run', async () => {
    let after = false;
    await runDream(fx.deps, job(), [
      [
        'mergeDuplicates',
        async () => {
          throw new Error('broken');
        },
      ],
      [
        'linkDuplicates',
        async () => {
          after = true;
          return 1;
        },
      ],
    ]);
    expect(after).toBe(true);
    expect(await row()).toMatchObject({ state: 'failed', linked: 1 });
  });

  // Failed, not done: merge, links and contradictions read only what was saved since the place's
  // last done pass, so a done pause would drop what it skipped. The hourly check counts it a pass.
  it('a LoopWait is a pause: the step adds 0, the next steps run, and the run ends failed and waited', async () => {
    await runDream(fx.deps, job(), [
      [
        'rewriteTimeBound',
        async () => {
          throw new LoopWait('cap');
        },
      ],
      ['archiveUnused', archiveOne],
    ]);
    expect(await row()).toMatchObject({ state: 'failed', rewritten: 0, archived: 1 });
    expect(await runEvents()).toEqual([
      { runId, merged: 0, linked: 0, archived: 1, rewritten: 0, settled: 0, waited: true },
    ]);
  });

  it('a step that stops at the cap without throwing still ends the run waited', async () => {
    const capped: DreamStep = async () => {
      await fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`,
      );
      return 2; // what it merged before the cap, as merge and contradictions answer
    };
    try {
      await runDream(fx.deps, job(), [['mergeDuplicates', capped]]);
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`,
      );
    }
    expect(await row()).toMatchObject({ state: 'failed', merged: 2 });
    expect(await runEvents()).toEqual([expect.objectContaining({ merged: 2, waited: true })]);
  });

  it("keeps a memory a paused run skipped inside the next pass's window", async () => {
    // Saved after this file's earlier done passes, before the paused one.
    const skipped = await addMemory(fx, 'Acme moves to monthly billing.');
    try {
      await runDream(fx.deps, job(), [
        [
          'mergeDuplicates',
          async () => {
            throw new LoopWait('cap');
          },
        ],
      ]);
      const next = await fx.one<{ id: string }>(sql`
        insert into dream_runs (workspace_id, folder_node_id) values (${fx.kenso}, ${fx.folderId})
        returning id`);
      // Where the next pass's merge starts (resume.ts): the paused run stored no point and ended
      // failed, so it is passed over.
      const from = await withLoop(fx.deps.db, fx.kenso, (tx) =>
        resumePoint(
          tx,
          { id: next.id, workspaceId: fx.kenso, folderNodeId: fx.folderId, ownerPrincipalId: null },
          'merge',
        ),
      );
      const { inside } = await fx.one<{ inside: boolean }>(sql`
        select ${afterPoint(from)} as inside from memories m where m.id = ${skipped}`);
      expect(inside).toBe(true);
    } finally {
      await fx.admin.execute(
        sql`update memories set status = 'retired', valid_to = now() where id = ${skipped}`,
      );
    }
  });

  // Failed, as a pause: the next pass reads again what this one did not finish.
  it('a cancelled job stops the pass: the steps after it do not run, and the run ends failed and stopped', async () => {
    const cancel = new AbortController();
    const given: (AbortSignal | undefined)[] = [];
    let after = false;
    await runDream(
      fx.deps,
      job(),
      [
        [
          'linkDuplicates',
          async (_deps, _run, signal) => {
            given.push(signal);
            cancel.abort(); // the step returns what it linked before it saw the signal
            return 1;
          },
        ],
        [
          'settleContradictions',
          async () => {
            after = true;
            return 1;
          },
        ],
      ],
      cancel.signal,
    );
    expect(given).toHaveLength(1);
    expect(given[0]).toBe(cancel.signal);
    expect(after).toBe(false);
    expect(await row()).toMatchObject({ state: 'failed', linked: 1, settled: 0 });
    expect(await runEvents()).toEqual([
      { runId, merged: 0, linked: 1, archived: 0, rewritten: 0, settled: 0, stopped: true },
    ]);
  });

  // S-tier task 124: the links and contradiction steps go on where the place's last pass stopped.
  it('a cancelled pass stores where its step stopped, a budget stop ends done, and each next pass goes on after the point', async () => {
    const globex = (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/globex' })).id;
    const mine: string[] = [];
    const theirs: string[] = [];
    for (const [i, name] of ['Aviato', 'Bachmanity', 'Coleman', 'Dinesh Co'].entries()) {
      const axis = 700 + i * 5;
      theirs.push(
        await memoryAt(fx, { folderNodeId: globex }, `${name} pays yearly.`, axisVector(axis, 0.2)),
      );
      mine.push(
        await memoryAt(
          fx,
          { folderNodeId: fx.folderId },
          `${name} pays each year.`,
          axisVector(axis),
        ),
      );
    }
    const point = () =>
      fx.one<{ id: string | null; atStart: boolean }>(sql`
        select links_after_id as id, links_after_at = started_at as "atStart"
          from dream_runs where id = ${runId}`);
    const nextRun = async () => {
      runId = (
        await fx.one<{ id: string }>(sql`
          insert into dream_runs (workspace_id, folder_node_id) values (${fx.kenso}, ${fx.folderId})
          returning id`)
      ).id;
    };
    // Two memories a pass; the cancelled one is cancelled once its first link commits.
    const cancel = new AbortController();
    const budgeted =
      (deps: LoopDeps): DreamStep =>
      (_deps, run, signal) =>
        linkDuplicates(deps, run, signal, 2);
    let opened = 0;
    const cancelling: LoopDeps = {
      ...fx.deps,
      db: new Proxy(fx.deps.db, {
        get(target, prop, receiver) {
          if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
          return async (...args: Parameters<typeof target.transaction>) => {
            opened += 1;
            if (opened === 3) cancel.abort(); // the step's third: the first memory's link
            return target.transaction(...args);
          };
        },
      }),
    };
    try {
      await runDream(fx.deps, job(), [['linkDuplicates', budgeted(cancelling)]], cancel.signal);
      expect(await row()).toMatchObject({ state: 'failed', linked: 1 });
      expect(await point()).toMatchObject({ id: mine[0] });

      await nextRun();
      await runDream(fx.deps, job(), [['linkDuplicates', budgeted(fx.deps)]]);
      expect(await row()).toMatchObject({ state: 'done', linked: 2 });
      expect(await point()).toMatchObject({ id: mine[2] });

      await nextRun();
      await runDream(fx.deps, job(), [['linkDuplicates', budgeted(fx.deps)]]);
      expect(await row()).toMatchObject({ state: 'done', linked: 1 });
      // It read to the newest memory: its own start, so the next pass reads the normal window.
      expect(await point()).toMatchObject({ id: null, atStart: true });
    } finally {
      await fx.admin.execute(sql`
        update memories set status = 'retired', valid_to = now()
         where id = any(${`{${[...mine, ...theirs].join(',')}}`}::uuid[])`);
    }
  });

  it('a step that meets LoopNotReady ends the pass: the row stays running and nothing throws', async () => {
    let after = false;
    await runDream(fx.deps, job(), [
      [
        'mergeDuplicates',
        async () => {
          throw new LoopNotReady(fx.kenso, 'key_not_active');
        },
      ],
      [
        'linkDuplicates',
        async () => {
          after = true;
          return 1;
        },
      ],
    ]);
    expect(after).toBe(false);
    expect(await row()).toMatchObject({ state: 'running', finished_at: null });
    expect(await runEvents()).toEqual([]);
  });

  it('a key revoked during the pass leaves the row running, and nothing throws', async () => {
    const revoke: DreamStep = async () => {
      await fx.admin.execute(
        sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
      );
      return 1;
    };
    try {
      await runDream(fx.deps, job(), [['mergeDuplicates', revoke]]);
    } finally {
      await fx.admin.execute(
        sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
      );
    }
    expect(await row()).toMatchObject({ state: 'running', finished_at: null });
    expect(await runEvents()).toEqual([]);
  });

  // Last: it switches the loop off for the rest of the file.
  it('does nothing where the loop is off', async () => {
    await putLoopSettings(fx.ctx, fx.asAdmin, {
      enabled: false,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    let ran = false;
    await runDream(fx.deps, job(), [
      [
        'mergeDuplicates',
        async () => {
          ran = true;
          return 0;
        },
      ],
    ]);
    expect(ran).toBe(false);
    expect(await row()).toMatchObject({ state: 'queued', started_at: null });
  });
});
