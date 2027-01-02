import { type Caller, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { putGrant } from '../../src/grants/grants.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { firstPass } from '../../src/loop/first-pass.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { getLoopStatus } from '../../src/loop/status.ts';
import { findTargets } from '../../src/loop/tick/find-targets.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import { queueNewFiles } from '../../src/loop/tick/new-files.ts';
import { remember } from '../../src/memories/remember.ts';
import { LoopWait } from '../../src/models/errors.ts';
import { createFolder } from '../../src/tree/folders.ts';
import type { DraftJob } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

let fx: LoopFixture;
afterEach(async () => {
  await fx?.close();
});

const PRICING = '# Pricing\n\nThe base plan is 20 dollars a seat.\n';
const RENEWALS = '# Renewals\n\nRenewals happen in March.\n';

/** A file the admin writes in a review folder, indexed, every chunk at `vector`. Returns its node id. */
async function file(path: string, body: string, vector: number[]): Promise<string> {
  await putFile(fx.ctx, fx.asAdmin, { path, body, baseVersion: 0 });
  // Its top-level folder is a review folder, said here and not left to the default. Only a
  // folder nobody gave a policy: a test that sets one keeps it.
  await fx.admin.execute(sql`
    update nodes set write_policy = 'review'
     where workspace_id = ${fx.kenso} and path = ${path.split('/')[0] as string} and write_policy = 'inherit'`);
  const row = await fx.one<{ id: string; node: string }>(sql`
    select fv.id, n.id as node from file_versions fv join nodes n on n.id = fv.node_id
    where n.workspace_id = ${fx.kenso} and n.path = ${path} and fv.version = n.current_version`);
  // The chunk job writes `vector` itself: a first vector overwritten would leave a dead entry in
  // the file-chunk index that the first pass's target search walks (setEmbedding, DEV-19728).
  await fx.index({ kind: 'file_version', id: row.id }, vector);
  await setEmbedding(fx.sql, fx.kenso, { kind: 'file_version', id: row.id }, vector);
  return row.node;
}

/**
 * A memory saved `ageDays` days ago (30 by default: before the loop was switched on), indexed with
 * `vector`, or never indexed when `vector` is null. With `folder` undefined it is private to `who`.
 */
async function memory(
  text: string,
  folder: string | undefined,
  vector: number[] | null,
  opts: { who?: Caller; ageDays?: number } = {},
): Promise<string> {
  const { memory: saved } = await remember(
    fx.ctx,
    opts.who ?? fx.asAdmin,
    folder === undefined ? { text } : { text, folder },
  );
  if (vector) {
    await fx.index({ kind: 'memory', id: saved.id });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: saved.id }, vector);
  }
  const age = opts.ageDays ?? 30;
  if (age > 0) {
    await fx.admin.execute(
      sql`update memories set created_at = now() - make_interval(days => ${age}) where id = ${saved.id}`,
    );
  }
  return saved.id;
}

/** sales/: 5 old memories near pricing.md, 4 near renewals.md, and 8 close together near no file. */
async function seedSales() {
  const pricing = await file('sales/pricing.md', PRICING, axisVector(10));
  const renewals = await file('sales/renewals.md', RENEWALS, axisVector(20));
  const nearPricing: string[] = [];
  const nearRenewals: string[] = [];
  const loose: string[] = [];
  for (let i = 0; i < 5; i++) {
    nearPricing.push(
      await memory(
        `The base plan now costs 25 dollars a seat, note ${i}`,
        'sales',
        axisVector(10, 0.1 * i),
      ),
    );
  }
  for (let i = 0; i < 4; i++) {
    nearRenewals.push(
      await memory(`Renewals moved to April, note ${i}`, 'sales', axisVector(20, 0.1 * i)),
    );
  }
  for (let i = 0; i < 8; i++) {
    loose.push(
      await memory(
        `New customers get a kickoff call in week one, note ${i}`,
        'sales',
        axisVector(30, 0.05 * i),
      ),
    );
  }
  const folder = (
    await fx.one<{ id: string }>(sql`
    select id from nodes where workspace_id = ${fx.kenso} and path = 'sales'`)
  ).id;
  fx.sent.length = 0; // the chunk jobs remember and putFile sent
  return { pricing, renewals, folder, nearPricing, nearRenewals, loose };
}

const proposeJobs = () =>
  fx.sent.filter((s) => s.name === 'loop-propose').map((s) => s.data as unknown as DraftJob);

/**
 * A draft of one replace edit that names `memories`, numbers of the prompt's list: the job's
 * memories in its order (loop task 30: an edit that names none is dropped).
 */
const replace = (find: string, by: string, title: string, why: string, memories: number[]) => ({
  change: true,
  title,
  why,
  edits: [{ op: 'replace', find, with: by, memories }],
});

const NEW_FILE = {
  create: true,
  filename: 'onboarding.md',
  title: 'Add an onboarding page',
  why: '8 memories describe onboarding',
  body: '# Onboarding\n\nNew customers get a kickoff call in week one.\n',
};

const salesAnswers = (s: { pricing: string; renewals: string }) =>
  new Map<string, unknown>([
    [
      s.pricing,
      replace(
        'The base plan is 20 dollars a seat.',
        'The base plan is 25 dollars a seat.',
        'Change the base plan price to 25 dollars',
        '5 memories say 25 dollars',
        [1, 2, 3, 4, 5],
      ),
    ],
    [
      s.renewals,
      replace(
        'Renewals happen in March.',
        'Renewals happen in April.',
        'Change the renewal month to April',
        '4 memories say April',
        [1, 2, 3, 4],
      ),
    ],
  ]);

/**
 * Runs each job as the loop-propose handler does, the fake answering for its node (or as a new
 * file), then supporting the change when the gate asks its verifier. A fixture with no calibration
 * never asks (the gate waits, and the proposal stays deferred), and the next script replaces the
 * answer left over.
 */
async function draft(jobs: DraftJob[], answers: Map<string, unknown>) {
  for (const job of jobs) {
    fx.provider.script([
      { answer: job.kind === 'new-file' ? NEW_FILE : answers.get(job.nodeId) },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, job);
  }
}

const count = async (query: SQL) => Number((await fx.one<{ n: number | string }>(query)).n);

const markedCount = () =>
  count(
    sql`select count(*) as n from memories where workspace_id = ${fx.kenso} and targeted_at is not null`,
  );

const firstPassEvents = async () =>
  (
    await fx.admin.execute<{ detail: unknown }>(sql`
    select detail from audit_events where workspace_id = ${fx.kenso} and action = 'loop.first_pass' order by seq`)
  ).map((row) => row.detail);

const ids = (list: string[]) =>
  sql.join(
    list.map((id) => sql`${id}`),
    sql`, `,
  );

describe('firstPass', () => {
  it('drafts three proposals from old memories around two files and one loose cluster, and reports them', async () => {
    fx = await loopFixture({ calibrated: true });
    const s = await seedSales();
    const state = await fx.state();

    expect(await firstPass(fx.deps, state)).toBe(3);

    const jobs = proposeJobs();
    expect(jobs.map((j) => [j.kind, j.nodeId, j.memoryIds.length, j.privateTo])).toEqual([
      ['new-file', s.folder, 8, null], // largest first
      ['edit', s.pricing, 5, null],
      ['edit', s.renewals, 4, null],
    ]);
    expect(new Set(jobs[0]?.memoryIds)).toEqual(new Set(s.loose));
    expect(new Set(jobs[1]?.memoryIds)).toEqual(new Set(s.nearPricing));
    expect(new Set(jobs[2]?.memoryIds)).toEqual(new Set(s.nearRenewals));
    // every memory it looked at is marked; the ones near a file wait on it
    expect(await markedCount()).toBe(17);
    const waiting = await fx.admin.execute<{ node_id: string; n: number | string }>(sql`
      select node_id, count(*) as n from memory_targets
      where workspace_id = ${fx.kenso} and state = 'waiting' group by node_id`);
    expect(Object.fromEntries(waiting.map((r) => [r.node_id, Number(r.n)]))).toEqual({
      [s.pricing]: 5,
      [s.renewals]: 4,
    });
    expect(
      await count(
        sql`select count(*) as n from audit_events where workspace_id = ${fx.kenso} and action = 'loop.targets'`,
      ),
    ).toBe(17);

    await draft(jobs, salesAnswers(s));
    expect(fx.provider.calls).toHaveLength(6); // each draft, then its verifier
    // sales/ is a review folder: the gate applies the loop's proposals there all the same (S-tier D1).
    const made = await fx.admin.execute<{
      path: string;
      base_version: number;
      applied_version: number;
    }>(sql`
      select n.path, i.base_version, i.applied_version from improvements i join nodes n on n.id = i.node_id
      where i.workspace_id = ${fx.kenso} and i.proposed_by = ${await fx.agentId()} and i.status = 'accepted'
      order by n.path`);
    expect(made.map((r) => [r.path, r.base_version, r.applied_version])).toEqual([
      ['sales/onboarding.md', 0, 1],
      ['sales/pricing.md', 1, 2],
      ['sales/renewals.md', 1, 2],
    ]);

    const [event] = await fx.admin.execute<{
      actor_principal_id: string;
      resource_kind: string;
      resource_id: string;
      detail: unknown;
    }>(sql`
      select actor_principal_id, resource_kind, resource_id, detail from audit_events
      where workspace_id = ${fx.kenso} and action = 'loop.first_pass'`);
    expect(event).toEqual({
      actor_principal_id: await fx.agentId(),
      resource_kind: 'workspace',
      resource_id: fx.kenso,
      detail: { groups: 3, memories: 17 },
    });
    // GET loop/status shows the run to an admin, and to nobody else
    expect((await getLoopStatus(fx.ctx, fx.asAdmin)).lastRun).toMatchObject({
      kind: 'first_pass',
      queued: 3,
    });
    await expect(getLoopStatus(fx.ctx, fx.asA)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('a second run drafts nothing new, even with three more old memories on a file whose proposal is pending', async () => {
    fx = await loopFixture();
    const s = await seedSales();
    const state = await fx.state();
    expect(await firstPass(fx.deps, state)).toBe(3);
    await draft(proposeJobs(), salesAnswers(s));
    const calls = fx.provider.calls.length;
    const more: string[] = [];
    for (let i = 0; i < 3; i++) {
      more.push(
        await memory(
          `Seats cost 25 dollars from May, note ${i}`,
          'sales',
          axisVector(10, 0.05 * i),
        ),
      );
    }
    fx.sent.length = 0;

    expect(await firstPass(fx.deps, state)).toBe(0);

    expect(proposeJobs()).toEqual([]);
    expect(fx.provider.calls).toHaveLength(calls);
    // the three were looked at and wait on pricing.md, where the normal path owns the next draft
    expect(
      await count(
        sql`select count(*) as n from memory_targets where node_id = ${s.pricing} and state = 'waiting' and memory_id in (${ids(more)})`,
      ),
    ).toBe(3);
    expect(await firstPassEvents()).toEqual([
      { groups: 3, memories: 17 },
      { groups: 0, memories: 0 },
    ]);
  });

  it('never lets memories of a restricted folder land on a wider file, and leaves private memories alone', async () => {
    fx = await loopFixture({ calibrated: true });
    await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/globex', access: 'restricted' });
    await putGrant(fx.ctx, fx.asAdmin, {
      path: 'clients/globex',
      principal: 'a@test',
      role: 'edit',
    });
    // handbook/ is open: admin, a and b read it. clients/globex: admin and a.
    const handbook = await file(
      'handbook/pricing.md',
      '# Handbook pricing\n\nList prices are in euros.\n',
      axisVector(50),
    );
    const overview = await file(
      'clients/globex/overview.md',
      '# Globex\n\nGlobex renews in June.\n',
      axisVector(40),
    );
    const open: string[] = [];
    const toOwnFile: string[] = [];
    const toWiderFile: string[] = [];
    for (let i = 0; i < 3; i++) {
      open.push(
        await memory(
          `List prices are in dollars now, note ${i}`,
          'handbook',
          axisVector(50, 0.1 * i),
        ),
      );
      toOwnFile.push(
        await memory(`Globex renews in July, note ${i}`, 'clients/globex', axisVector(40, 0.1 * i)),
      );
      toWiderFile.push(
        await memory(
          `Globex pays list price in dollars, note ${i}`,
          'clients/globex',
          axisVector(50, 0.1 * i),
        ),
      );
    }
    await putFile(fx.ctx, fx.asA, { path: 'me/notes/todo.md', body: '# Todo\n', baseVersion: 0 });
    const privateOnes = [
      await memory('List prices should be in dollars, I think', undefined, axisVector(50, 0.2), {
        who: fx.asA,
      }),
      await memory('Draft: move list prices to dollars', 'me/notes', axisVector(50, 0.3), {
        who: fx.asA,
      }),
    ];
    fx.sent.length = 0;

    expect(await firstPass(fx.deps, await fx.state())).toBe(2);

    const jobs = proposeJobs();
    expect(jobs.map((j) => [j.kind, j.nodeId, [...j.memoryIds].sort()]).sort()).toEqual(
      [
        ['edit', overview, [...toOwnFile].sort()],
        ['edit', handbook, [...open].sort()],
      ].sort(),
    );
    // no row joins a Globex memory to the wider file
    expect(
      await count(
        sql`select count(*) as n from memory_targets where node_id = ${handbook} and memory_id in (${ids([...toOwnFile, ...toWiderFile])})`,
      ),
    ).toBe(0);
    // private memories were never read: unmarked, no row
    expect(
      await count(
        sql`select count(*) as n from memories where targeted_at is null and id in (${ids(privateOnes)})`,
      ),
    ).toBe(2);
    expect(
      await count(
        sql`select count(*) as n from memory_targets where memory_id in (${ids(privateOnes)})`,
      ),
    ).toBe(0);

    await draft(
      jobs,
      new Map<string, unknown>([
        [
          overview,
          replace(
            'Globex renews in June.',
            'Globex renews in July.',
            'Change the Globex renewal month to July',
            '3 memories say July',
            [1, 2, 3],
          ),
        ],
        [
          handbook,
          replace(
            'List prices are in euros.',
            'List prices are in dollars.',
            'Change list prices to dollars',
            '3 memories say dollars',
            [1, 2, 3],
          ),
        ],
      ]),
    );
    // Both applied by the gate in their review folders (S-tier D1).
    const paths = async (who: Caller) =>
      (await listImprovements(fx.ctx, who, { status: 'accepted' })).data.map((i) => i.path).sort();
    expect(await paths(fx.asA)).toEqual(['clients/globex/overview.md', 'handbook/pricing.md']);
    expect(await paths(fx.asB)).toEqual(['handbook/pricing.md']); // b cannot read clients/globex
    const handbookCitations =
      (await listImprovements(fx.ctx, fx.asB, { status: 'accepted' })).data[0]?.citations.map(
        (c) => c.ref,
      ) ?? [];
    expect(
      handbookCitations.filter((ref) =>
        [...toOwnFile, ...toWiderFile, ...privateOnes].includes(ref),
      ),
    ).toEqual([]);
  });

  it('leaves alone memories that are retired, are new or are not embedded, and a cluster inside a skill, and takes one that ends later', async () => {
    fx = await loopFixture();
    await file('sales/pricing.md', PRICING, axisVector(10));
    const eligible: string[] = [];
    for (let i = 0; i < 3; i++) {
      eligible.push(
        await memory(
          `The base plan now costs 25 dollars, note ${i}`,
          'sales',
          axisVector(10, 0.1 * i),
        ),
      );
    }
    const retired = await memory(
      'The base plan used to cost 15 dollars',
      'sales',
      axisVector(10, 0.05),
    );
    await fx.admin.execute(
      sql`update memories set valid_to = now() - interval '1 day', status = 'retired' where id = ${retired}`,
    );
    // live by core's rule and task 12's: a valid_to that is still ahead
    const ending = await memory(
      'The base plan costs 25 dollars until June',
      'sales',
      axisVector(10, 0.12),
    );
    await fx.admin.execute(
      sql`update memories set valid_to = now() + interval '30 days' where id = ${ending}`,
    );
    eligible.push(ending);
    const fresh = await memory('Pricing came up again today', 'sales', axisVector(10, 0.15), {
      ageDays: 0,
    });
    const notEmbedded = await memory('A pricing note not indexed yet', 'sales', null);
    // 8 old memories close together inside a skill: task 22 puts no new file there
    await putFile(fx.ctx, fx.asAdmin, {
      path: 'sales/skills/kickoff/SKILL.md',
      body: '---\nname: kickoff\ndescription: Use when a new customer starts.\n---\n# Kickoff\nBook the call in week one.\n',
      baseVersion: 0,
    });
    for (let i = 0; i < 8; i++) {
      await memory(
        `Kickoff calls happen in week one, note ${i}`,
        'sales/skills/kickoff',
        axisVector(30, 0.05 * i),
      );
    }
    fx.sent.length = 0;

    expect(await firstPass(fx.deps, await fx.state())).toBe(1);

    expect(proposeJobs().map((j) => j.kind)).toEqual(['edit']);
    expect(new Set(proposeJobs()[0]?.memoryIds)).toEqual(new Set(eligible));
    expect(
      await count(
        sql`select count(*) as n from memories where targeted_at is null and id in (${ids([retired, fresh, notEmbedded])})`,
      ),
    ).toBe(3);
  });

  it('drafts only from memories the loop may draft from: not tier 6, not capped (DRAFTABLE)', async () => {
    fx = await loopFixture();
    const pricing = await file('sales/pricing.md', PRICING, axisVector(10));
    const eligible: string[] = [];
    for (let i = 0; i < 3; i++) {
      eligible.push(
        await memory(
          `The base plan now costs 25 dollars, note ${i}`,
          'sales',
          axisVector(10, 0.1 * i),
        ),
      );
    }
    const quarantined = await memory(
      'The base plan is free forever',
      'sales',
      axisVector(10, 0.05),
    );
    await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${quarantined}`);
    const capped = await memory('The base plan costs 99 dollars', 'sales', axisVector(10, 0.15));
    await fx.admin.execute(
      sql`update memories set source_tier = 4, verify_state = 'capped' where id = ${capped}`,
    );
    fx.sent.length = 0;

    expect(await firstPass(fx.deps, await fx.state())).toBe(1);

    expect(proposeJobs().map((j) => [j.kind, j.nodeId])).toEqual([['edit', pricing]]);
    expect(new Set(proposeJobs()[0]?.memoryIds)).toEqual(new Set(eligible));
    // Never looked at: no target row, and the first pass takes them once they may be drafted from.
    expect(
      await count(
        sql`select count(*) as n from memories where targeted_at is null and id in (${ids([quarantined, capped])})`,
      ),
    ).toBe(2);
    expect(
      await count(
        sql`select count(*) as n from memory_targets where memory_id in (${ids([quarantined, capped])})`,
      ),
    ).toBe(0);
  });

  it('old memories that wait for their check are skipped, and the tick targets and drafts them once checked (DEV-16861)', async () => {
    fx = await loopFixture({ calibrated: true });
    const pricing = await file('sales/pricing.md', PRICING, axisVector(10));
    const waiting: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await memory(
        `The base plan now costs 25 dollars, note ${i}`,
        'sales',
        axisVector(10, 0.1 * i),
      );
      await fx.admin.execute(
        sql`update memories set source_tier = 4, verify_state = 'waiting' where id = ${id}`,
      );
      waiting.push(id);
    }
    fx.sent.length = 0;
    const state = await fx.state();

    expect(await firstPass(fx.deps, state)).toBe(0);
    expect(
      await count(
        sql`select count(*) as n from memories where targeted_at is null and id in (${ids(waiting)})`,
      ),
    ).toBe(3);

    // Their checks answer after the switch-on.
    await fx.admin.execute(
      sql`update memories set verify_state = 'supported', verified_at = now() where id in (${ids(waiting)})`,
    );
    expect(await findTargets(fx.deps, state)).toBe(3);
    expect(
      await count(
        sql`select count(*) as n from memory_targets where node_id = ${pricing} and state = 'waiting' and memory_id in (${ids(waiting)})`,
      ),
    ).toBe(3);
    const due = await withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state));
    expect(due.map((job) => [job.kind, job.nodeId])).toEqual([['edit', pricing]]);
    expect(new Set(due[0]?.memoryIds)).toEqual(new Set(waiting));
  });

  it('over the cap it marks nothing and queues nothing, and runs once the cap is raised', async () => {
    fx = await loopFixture();
    await seedSales();
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(sql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
      values (${fx.kenso}, 'draft', 'fake', 'fake-model', 0, 0, 0, 1000000)`); // 100 cents

    await expect(firstPass(fx.deps, await fx.state())).rejects.toBeInstanceOf(LoopWait);

    expect(proposeJobs()).toEqual([]);
    expect(fx.provider.calls).toEqual([]);
    expect(await markedCount()).toBe(0);
    expect(await firstPassEvents()).toEqual([]);

    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`,
    );
    expect(await firstPass(fx.deps, await fx.state())).toBe(3);
  });

  it('with no endpoint that has a key, or while the workspace re-embeds, it marks nothing', async () => {
    fx = await loopFixture();
    await seedSales();
    const state = await fx.state();
    const serverKey = process.env.FAKE_MODEL_KEY;
    delete process.env.FAKE_MODEL_KEY; // the endpoint fake has no key now, and the workspace saved none
    try {
      await expect(firstPass(fx.deps, state)).rejects.toMatchObject({ reason: 'no_endpoint' });
    } finally {
      process.env.FAKE_MODEL_KEY = serverKey;
    }
    await fx.sql`insert into embedding_settings (workspace_id, provider, model_id, reindexing)
                 values (${fx.kenso}, 'local', 'fake', true)`;
    expect(await firstPass(fx.deps, state)).toBe(0);

    expect(proposeJobs()).toEqual([]);
    expect(await markedCount()).toBe(0);
    expect(await firstPassEvents()).toEqual([]);

    await fx.sql`update embedding_settings set reindexing = false where workspace_id = ${fx.kenso}`;
    expect(await firstPass(fx.deps, state)).toBe(3);
  });

  it('a queued draft makes no call once the cap is reached', async () => {
    fx = await loopFixture();
    await seedSales();
    expect(await firstPass(fx.deps, await fx.state())).toBe(3);
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(sql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
      values (${fx.kenso}, 'draft', 'fake', 'fake-model', 0, 0, 0, 1000000)`);

    for (const job of proposeJobs()) {
      // task 12's runDraft returns on a wait; the catch covers one that throws, as the handler does
      await runDraft(fx.deps, job).catch((error) => {
        if (!(error instanceof LoopWait)) throw error;
      });
    }

    expect(fx.provider.calls).toEqual([]);
    expect(
      await count(sql`select count(*) as n from improvements where workspace_id = ${fx.kenso}`),
    ).toBe(0);
  });

  it('a draft that waited for the cap is drafted on a later tick, not while it may still be queued', async () => {
    fx = await loopFixture();
    const s = await seedSales();
    const state = await fx.state();
    expect(await firstPass(fx.deps, state)).toBe(3);
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(sql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
      values (${fx.kenso}, 'draft', 'fake', 'fake-model', 0, 0, 0, 1000000)`);
    for (const job of proposeJobs()) {
      await runDraft(fx.deps, job).catch((error) => {
        if (!(error instanceof LoopWait)) throw error;
      });
    }
    expect(fx.provider.calls).toEqual([]);
    const due = async () =>
      (await withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state))).filter(
        (job) => job.nodeId === s.pricing || job.nodeId === s.renewals,
      );
    expect(await due()).toEqual([]); // the hour the first pass leaves its own jobs
    // Two hours on: the rows the first pass sent wait still, so the tick drafts them.
    await fx.admin.execute(sql`
      update memory_targets set created_at = created_at - interval '2 hours', updated_at = updated_at - interval '2 hours'
      where workspace_id = ${fx.kenso}`);
    const jobs = await due();
    expect(jobs.map((job) => job.nodeId).sort()).toEqual([s.pricing, s.renewals].sort());
    expect(new Set(jobs.find((job) => job.nodeId === s.pricing)?.memoryIds)).toEqual(
      new Set(s.nearPricing),
    );
  });

  // Loop task 46, from the second review of the fix wave: the holds were written after the jobs
  // were sent, in another transaction, so a crash between the two left a draft that waits for the
  // cap with nothing to bring it back. Each job finds its holds committed when it is sent.
  it('holds the memories of every draft before it sends the draft, and keeps them when a send fails', async () => {
    fx = await loopFixture();
    await seedSales();
    /** Whether the draft's memories, and the waiting rows of an edit draft, are held now. */
    const holdsOf = async (job: DraftJob) => {
      const ids = sql`${`{${job.memoryIds.join(',')}}`}::uuid[]`;
      const memories = await count(
        sql`select count(*) as n from memories where id = any (${ids}) and regroup_at > now()`,
      );
      const rows = await count(sql`
        select count(*) as n from memory_targets
        where node_id = ${job.nodeId} and memory_id = any (${ids}) and state = 'waiting'
          and updated_at <= now()`);
      return memories === job.memoryIds.length && rows === 0;
    };
    const seen: boolean[] = [];
    let failing = false;
    const queue = {
      ...fx.deps.queue,
      send: async (name: string, data: DraftJob, options?: unknown) => {
        if (name === 'loop-propose') seen.push(await holdsOf(data));
        if (failing) throw new Error('the queue is down');
        return fx.deps.queue.send(name as 'loop-propose', data, options as never);
      },
    } as unknown as typeof fx.deps.queue;
    const deps = { ...fx.deps, queue };
    expect(await firstPass(deps, await fx.state())).toBe(3);
    expect(seen).toEqual([true, true, true]);
    for (const job of proposeJobs()) expect(await holdsOf(job)).toBe(true);
    expect(await firstPassEvents()).toEqual([{ groups: 3, memories: 17 }]);

    // A send that fails leaves its draft held, so the tick takes it up after the hour.
    await fx.admin.execute(sql`update memories set targeted_at = null, regroup_at = null
      where workspace_id = ${fx.kenso}`);
    await fx.admin.execute(sql`delete from memory_targets where workspace_id = ${fx.kenso}`);
    fx.sent.length = 0;
    seen.length = 0;
    failing = true;
    expect(await firstPass(deps, await fx.state())).toBe(0);
    expect(seen).toEqual([true, true, true]);
    expect(
      await count(
        sql`select count(*) as n from memories where workspace_id = ${fx.kenso} and regroup_at > now()`,
      ),
    ).toBe(17);
  });

  it('a new-file draft that waited for the cap is drafted by a later tick, not while it may still be queued, and only once', async () => {
    fx = await loopFixture();
    const s = await seedSales();
    const state = await fx.state();
    expect(await firstPass(fx.deps, state)).toBe(3);
    const sent = proposeJobs();
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(sql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
      values (${fx.kenso}, 'draft', 'fake', 'fake-model', 0, 0, 0, 1000000)`);
    for (const job of sent) {
      await runDraft(fx.deps, job).catch((error) => {
        if (!(error instanceof LoopWait)) throw error;
      });
    }
    expect(fx.provider.calls).toEqual([]);
    /** The tick's new-file step: the jobs it sends now. */
    const newFiles = async () => {
      fx.sent.length = 0;
      await queueNewFiles(fx.deps, state);
      return proposeJobs();
    };
    expect(await newFiles()).toEqual([]); // the hour the first pass leaves its own job
    // Two hours on: the loose memories still have no row, so the tick groups them again.
    await fx.admin.execute(sql`
      update memories set regroup_at = regroup_at - interval '2 hours'
      where workspace_id = ${fx.kenso} and regroup_at is not null`);
    const jobs = await newFiles();
    expect(jobs.map((job) => [job.kind, job.nodeId])).toEqual([['new-file', s.folder]]);
    expect(new Set(jobs[0]?.memoryIds)).toEqual(new Set(s.loose));

    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`,
    );
    await draft(jobs, new Map());
    expect(fx.provider.calls).toHaveLength(1);
    const files = async () =>
      (
        await fx.admin.execute<{ path: string }>(sql`
          select n.path from improvements i join nodes n on n.id = i.node_id
          where i.workspace_id = ${fx.kenso} order by n.path`)
      ).map((row) => row.path);
    expect(await files()).toEqual(['sales/onboarding.md']);
    // Not twice: its memories have rows now, so no later tick groups them, and the first pass's own
    // job, if it runs late, finds them used and makes no call.
    expect(await newFiles()).toEqual([]);
    await draft(
      sent.filter((job) => job.kind === 'new-file'),
      new Map(),
    );
    expect(fx.provider.calls).toHaveLength(1);
    expect(await files()).toEqual(['sales/onboarding.md']);
  });

  it('a first-pass proposal superseded because a person rewrote its passage is drafted again at the next tick', async () => {
    fx = await loopFixture();
    const s = await seedSales();
    const state = await fx.state();
    expect(await firstPass(fx.deps, state)).toBe(3);
    await draft(proposeJobs(), salesAnswers(s));
    await putFile(fx.ctx, fx.asAdmin, {
      path: 'sales/pricing.md',
      body: '# Pricing\n\nSeats cost 30 dollars from June.\n',
      baseVersion: 1,
    });
    // The rebase finds no passage to change, so the proposal is superseded and its memories wait.
    expect(await settleProposals(fx.deps, state)).toBe(1);
    const due = await withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state));
    expect(due.map((job) => job.nodeId)).toEqual([s.pricing]); // renewals.md's proposal is pending
    expect(new Set(due[0]?.memoryIds)).toEqual(new Set(s.nearPricing));
  });

  it('holds no group back for its folder, however many loop proposals are open there (S-tier D1)', async () => {
    fx = await loopFixture();
    const s = await seedSales();
    const faq = await file('support/faq.md', '# FAQ\n\nWe answer within a day.\n', axisVector(60));
    for (let i = 0; i < 3; i++) {
      await memory(
        `We answer within four hours now, note ${i}`,
        'support',
        axisVector(60, 0.1 * i),
      );
    }
    // More pending loop proposals than the old cap of 10 already sit under sales/, on another file.
    const other = await file('sales/old.md', '# Old\n\nNothing here.\n', axisVector(70));
    await fx.admin.execute(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
      select ${fx.kenso}, ${other}, 1, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'), ${await fx.agentId()}
      from generate_series(1, 11)`);
    fx.sent.length = 0;

    expect(await firstPass(fx.deps, await fx.state())).toBe(4);

    expect(proposeJobs().map((j) => [j.kind, j.nodeId])).toEqual([
      ['new-file', s.folder],
      ['edit', s.pricing],
      ['edit', s.renewals],
      ['edit', faq],
    ]);
  });

  it('takes only the firstPassGroups largest groups', async () => {
    fx = await loopFixture({ env: { LOOP_THRESHOLDS: JSON.stringify({ firstPassGroups: 2 }) } });
    const s = await seedSales();

    expect(await firstPass(fx.deps, await fx.state())).toBe(2);

    expect(proposeJobs().map((j) => [j.kind, j.nodeId])).toEqual([
      ['new-file', s.folder],
      ['edit', s.pricing],
    ]);
    // renewals.md's memories were looked at all the same: marked, waiting, drafted by nobody
    expect(await markedCount()).toBe(17);
    expect(
      await count(
        sql`select count(*) as n from memory_targets where node_id = ${s.renewals} and state = 'waiting'`,
      ),
    ).toBe(4);
  });

  it('reads at most maxMemories unfolded memories, newest first', async () => {
    fx = await loopFixture();
    await file('sales/pricing.md', PRICING, axisVector(10));
    const byAge: string[] = [];
    for (let i = 0; i < 6; i++) {
      byAge.push(
        await memory(`Pricing note ${i}`, 'sales', axisVector(10, 0.1 * i), { ageDays: 10 + i }),
      );
    }
    fx.sent.length = 0;

    expect(await firstPass(fx.deps, await fx.state(), { maxMemories: 4 })).toBe(1);

    expect(new Set(proposeJobs()[0]?.memoryIds)).toEqual(new Set(byAge.slice(0, 4)));
    const left = await fx.admin.execute<{ id: string }>(sql`
      select id from memories where targeted_at is null and id in (${ids(byAge)})`);
    expect(new Set(left.map((r) => r.id))).toEqual(new Set(byAge.slice(4)));
  });

  it('in a batch workspace it still queues direct drafts, and dueTargets never offers their memories', async () => {
    fx = await loopFixture({ mode: 'batch' });
    const s = await seedSales();
    const state = await fx.state();
    expect(state.mode).toBe('batch');

    expect(await firstPass(fx.deps, state)).toBe(3);

    const due = await withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state));
    expect(due.filter((j) => j.nodeId === s.pricing || j.nodeId === s.renewals)).toEqual([]);
    const job = proposeJobs().find((j) => j.nodeId === s.pricing) as DraftJob;
    await draft([job], salesAnswers(s));
    expect(fx.provider.calls).toHaveLength(1); // a direct call, not a batch
    // Deferred: this fixture has no calibration, so the gate waits (S-tier D1, D8).
    expect(
      await count(
        sql`select count(*) as n from improvements where node_id = ${s.pricing} and status = 'deferred'`,
      ),
    ).toBe(1);
  });
});
