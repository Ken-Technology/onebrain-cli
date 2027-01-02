// S-tier D25 (task 14): a file past its review date, or not reviewed for 90 days, is checked by the
// loop against the memories saved about it since: consistent renews it as one-brain, inconsistent
// drafts a fix through the gate.
import { QUEUES } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../../src/agents/agents.ts';
import { getFile } from '../../src/files/get.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { applyReverify, prepareReverify } from '../../src/loop/propose/reverify.ts';
import { reverifyFiles } from '../../src/loop/tick/reverify.ts';
import { forget } from '../../src/memories/forget.ts';
import type { CallMeta, DraftJob } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addTarget } from './propose-helpers.ts';

let fx: LoopFixture;
let agent = '';
beforeAll(async () => {
  // The default counts no file's age (DEV-32643); this step's tests set the 90 days it was built on.
  fx = await loopFixture({ calibrated: true, env: { LOOP_THRESHOLDS: '{"reverifyDays":90}' } });
  agent = await fx.agentId();
  // clients is pinned to review in the fixture (task 70) and clients/acme inherits it; this test sets its own folder to direct (interfaces 13).
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
  // clients/acme asks for a review every 30 days.
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, review_every_days, updated_by)
    values (${fx.folderId}, ${fx.kenso}, 30, ${fx.adminId})
    on conflict (node_id) do update set review_every_days = 30`);
}, 60_000);
afterAll(() => fx?.close());

const BODY = '# Acme\n\nRenewal is in March.\n';
const NO_META = {
  endpoint: '',
  model: '',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
} as CallMeta;
let serial = 0;

/**
 * A file whose review date passed yesterday and that was reviewed `reviewedDaysAgo` days ago (null:
 * never), in `folder` (clients/acme by default; a missing folder is made).
 */
async function overdue(reviewedDaysAgo: number | null, folder = 'clients/acme', body = BODY) {
  const path = `${folder}/check-${++serial}.md`;
  const nodeId = await addFile(fx, path, body);
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, review_by, reviewed_at, updated_by, updated_at)
    values (${nodeId}, ${fx.kenso}, (now() at time zone 'utc')::date - 1,
            ${reviewedDaysAgo === null ? null : sql`now() - make_interval(days => ${reviewedDaysAgo})`},
            ${fx.adminId}, now() - interval '40 days')`);
  return { path, nodeId };
}

const meta = (nodeId: string) =>
  fx.one<{
    reviewed_by: string | null;
    reviewed_at: Date | null;
    review_by: string | null;
    updated_by: string;
  }>(sql`
    select reviewed_by, reviewed_at, review_by::text, updated_by from node_meta where node_id = ${nodeId}`);
const checks = (nodeId: string) =>
  fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
    select detail from audit_events where action = 'loop.reverify' and detail->>'nodeId' = ${nodeId} order by seq`);
const jobs = (nodeId: string) =>
  fx.sent
    .filter((job) => job.name === QUEUES.loopPropose)
    .map((job) => job.data as unknown as DraftJob)
    .filter((job) => job.kind === 'reverify' && job.nodeId === nodeId);
const in30Days = async () =>
  (await fx.one<{ d: string }>(sql`select ((now() at time zone 'utc')::date + 30)::text as d`)).d;
const tick = async () => reverifyFiles(fx.deps, await fx.state());

describe('reverifyFiles', () => {
  it('renews an overdue file with no newer memory as one-brain, with no model call', async () => {
    const file = await overdue(10);
    const calls = fx.provider.calls.length;
    expect(await tick()).toBeGreaterThanOrEqual(1);
    expect(fx.provider.calls.length).toBe(calls);
    const after = await meta(file.nodeId);
    expect(after).toMatchObject({
      reviewed_by: agent,
      updated_by: agent,
      review_by: await in30Days(),
    });
    expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
      { nodeId: file.nodeId, outcome: 'consistent' },
    ]);
    // Renewed: no longer due.
    await tick();
    expect(await checks(file.nodeId)).toHaveLength(1);
  });

  it('is due when it was created more than 90 days ago and never reviewed, with no review date', async () => {
    const path = `clients/acme/old-${++serial}.md`;
    const nodeId = await addFile(fx, path, BODY);
    await fx.admin.execute(
      sql`update nodes set created_at = now() - interval '91 days' where id = ${nodeId}`,
    );
    await tick();
    expect((await meta(nodeId)).reviewed_by).toBe(agent);
  });

  it('leaves a file with waiting rows alone', async () => {
    const waiting = await overdue(10);
    await addTarget(fx, await addMemory(fx, `Acme renews in April (${serial}).`), waiting.nodeId, {
      state: 'waiting',
    });
    await tick();
    expect(await checks(waiting.nodeId)).toEqual([]);
  });

  it("checks a file with an agent's write waiting for review, and not one with the loop's own open proposal", async () => {
    const bot = await createAgent(fx.ctx, fx.asA, { name: `bot-${++serial}`, owner: 'a@test' });
    const theirs = await overdue(10);
    const ours = await overdue(10);
    const open = (nodeId: string, by: string, status: string) =>
      fx.admin.execute(sql`
        insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, status, proposed_by, origin)
        values (${fx.kenso}, ${nodeId}, 1, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'),
                ${status}, ${by}, ${by === agent ? 'draft' : null})`);
    await open(theirs.nodeId, bot.id, 'pending');
    await open(ours.nodeId, agent, 'deferred');
    try {
      await tick();
      expect((await checks(theirs.nodeId)).map((row) => row.detail)).toEqual([
        { nodeId: theirs.nodeId, outcome: 'consistent' },
      ]);
      expect(await checks(ours.nodeId)).toEqual([]);
    } finally {
      await fx.admin.execute(sql`
        update improvements set status = 'superseded'
        where node_id in (${theirs.nodeId}, ${ours.nodeId}) and status in ('pending', 'deferred')`);
    }
  });

  it('sends one reverify job with the memories saved since the last check', async () => {
    const file = await overdue(10);
    const older = await addMemory(fx, `Acme renewed in March (${serial}).`);
    await fx.admin.execute(
      sql`update memories set created_at = now() - interval '20 days' where id = ${older}`,
    );
    const newer = await addMemory(fx, `Acme renews in April (${serial}).`);
    await addTarget(fx, older, file.nodeId, { state: 'considered', consideredVersion: 1 });
    await addTarget(fx, newer, file.nodeId, { state: 'considered', consideredVersion: 1 });
    await tick();
    expect(jobs(file.nodeId)).toEqual([
      {
        workspaceId: fx.kenso,
        kind: 'reverify',
        nodeId: file.nodeId,
        privateTo: null,
        memoryIds: [newer],
      },
    ]);
    expect(await checks(file.nodeId)).toEqual([]);
  });

  it('renews files with nothing new past reverifyPerTick, while the files that need a call wait', async () => {
    // reverifyPerTick (5) files that need a call, the oldest due, as while the loop waits for the
    // cap or an endpoint: their jobs do nothing and they are picked again every tick.
    const waiting: string[] = [];
    for (let i = 0; i < 5; i++) {
      const file = await overdue(200);
      await addTarget(fx, await addMemory(fx, `Acme renews in May (${serial}).`), file.nodeId, {
        state: 'considered',
        consideredVersion: 1,
      });
      waiting.push(file.nodeId);
    }
    try {
      // Behind them, a file with nothing new about it, and one more that needs a call.
      const free = await overdue(150);
      const later = await overdue(150);
      await addTarget(fx, await addMemory(fx, `Acme renews in May (${serial}).`), later.nodeId, {
        state: 'considered',
        consideredVersion: 1,
      });
      await tick();
      expect(waiting.map((nodeId) => jobs(nodeId).length)).toEqual([1, 1, 1, 1, 1]);
      expect((await meta(free.nodeId)).reviewed_by).toBe(agent);
      // The calls stay bounded: no job past reverifyPerTick.
      expect(jobs(later.nodeId)).toEqual([]);
      waiting.push(later.nodeId);
    } finally {
      // Out of the way of the tests below.
      await fx.admin.execute(sql`
        update node_meta set review_by = null, reviewed_at = now()
        where node_id = any (${`{${waiting.join(',')}}`}::uuid[])`);
    }
  });
});

describe('the reverify job', () => {
  /** An overdue file with one newer memory, and its job. */
  async function due(body = BODY) {
    const file = await overdue(10, 'clients/acme', body);
    const memory = await addMemory(fx, `Acme renews in April (${serial}).`);
    await addTarget(fx, memory, file.nodeId, { state: 'considered', consideredVersion: 1 });
    await tick();
    return { ...file, memory, job: jobs(file.nodeId).at(-1) as DraftJob };
  }

  it('renews the file when the answer is change: false', async () => {
    const file = await due();
    fx.provider.script([{ answer: { change: false, title: '', why: '', edits: [] } }]);
    await runDraft(fx.deps, file.job);
    expect((await meta(file.nodeId)).reviewed_by).toBe(agent);
    expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
      { nodeId: file.nodeId, outcome: 'consistent' },
    ]);
    expect((await getFile(fx.ctx, fx.asA, { path: file.path })).version).toBe(1);
  });

  it('drafts a fix through the gate when a newer memory contradicts the file, and leaves its review alone', async () => {
    const file = await due();
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Change the renewal month to April',
          why: 'A newer memory says April',
          edits: [
            {
              op: 'replace',
              find: 'Renewal is in March.',
              with: 'Renewal is in April.',
              memories: [1],
            },
          ],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, file.job);
    const after = await getFile(fx.ctx, fx.asA, { path: file.path });
    expect(after).toMatchObject({
      version: 2,
      body: '# Acme\n\nRenewal is in April.\n',
      changeKind: 'improvement',
    });
    const [fix] = await fx.admin.execute<{ status: string; origin: string }>(sql`
      select status, origin from improvements where node_id = ${file.nodeId} and origin = 'reverify'`);
    expect(fix).toEqual({ status: 'accepted', origin: 'reverify' });
    expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
      { nodeId: file.nodeId, outcome: 'fix' },
    ]);
    // review_by does not move on a fix (interfaces 5.3), and the fix keeps the file from the next tick.
    expect(await meta(file.nodeId)).toMatchObject({ reviewed_by: null, updated_by: fx.adminId });
    const before = jobs(file.nodeId).length;
    await tick();
    expect(jobs(file.nodeId)).toHaveLength(before);
  });

  // pg-boss keeps one job per key only while it waits (the queue's short policy), so a tick while
  // a job runs can send the same job again. The second finds the file no longer due: no call.
  it('makes no second call when the same job runs again after a renewal', async () => {
    const file = await due();
    fx.provider.script([{ answer: { change: false, title: '', why: '', edits: [] } }]);
    const calls = fx.provider.calls.length;
    await runDraft(fx.deps, file.job);
    const renewed = await meta(file.nodeId);
    await runDraft(fx.deps, file.job);
    expect(fx.provider.calls.length).toBe(calls + 1);
    expect(await meta(file.nodeId)).toEqual(renewed);
    expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
      { nodeId: file.nodeId, outcome: 'consistent' },
    ]);
  });

  it('makes no second call when the same job runs again after a fix', async () => {
    const file = await due();
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Change the renewal month to April',
          why: 'A newer memory says April',
          edits: [
            {
              op: 'replace',
              find: 'Renewal is in March.',
              with: 'Renewal is in April.',
              memories: [1],
            },
          ],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    const calls = fx.provider.calls.length;
    await runDraft(fx.deps, file.job);
    expect((await getFile(fx.ctx, fx.asA, { path: file.path })).version).toBe(2);
    await runDraft(fx.deps, file.job);
    expect(fx.provider.calls.length).toBe(calls + 2); // the draft and its verifier, once
    expect(await meta(file.nodeId)).toMatchObject({ reviewed_by: null, updated_by: fx.adminId });
    expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
      { nodeId: file.nodeId, outcome: 'fix' },
    ]);
  });

  it('does not stamp a file the call failed for once another run renewed it', async () => {
    const file = await due();
    fx.provider.script([{ answer: { change: false, title: '', why: '', edits: [] } }]);
    await runDraft(fx.deps, file.job);
    const stamp = () =>
      fx.one<{ updated_at: Date }>(
        sql`select updated_at from node_meta where node_id = ${file.nodeId}`,
      );
    const renewed = await stamp();
    // A second run of the job whose call failed for good, a minute on: the file is no longer due.
    const now = fx.clock.now;
    fx.clock.now = new Date(now.getTime() + 60_000);
    try {
      await applyReverify(fx.deps, file.job, null, NO_META);
    } finally {
      fx.clock.now = now;
    }
    expect(await stamp()).toEqual(renewed);
  });

  it('stamps the check when no edit of the answer applies, and drafts nothing', async () => {
    const file = await due();
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Change the renewal month',
          why: 'A newer memory says April',
          edits: [
            {
              op: 'replace',
              find: 'Not in the file.',
              with: 'Renewal is in April.',
              memories: [1],
            },
          ],
        },
      },
    ]);
    await runDraft(fx.deps, file.job);
    expect(await meta(file.nodeId)).toMatchObject({ reviewed_by: null, updated_by: agent });
    const [fixes] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from improvements where node_id = ${file.nodeId}`);
    expect(fixes?.n).toBe(0);
    expect(await checks(file.nodeId)).toEqual([]);
    const before = jobs(file.nodeId).length;
    await tick();
    expect(jobs(file.nodeId)).toHaveLength(before);
  });

  it('stamps the check when the call failed for good, and the file is not due again', async () => {
    const file = await due();
    await applyReverify(fx.deps, file.job, null, NO_META);
    const after = await meta(file.nodeId);
    expect(after.updated_by).toBe(agent);
    expect(after.reviewed_by).toBeNull();
    const before = jobs(file.nodeId).length;
    await tick();
    expect(jobs(file.nodeId)).toHaveLength(before);
    expect(await checks(file.nodeId)).toEqual([]);
  });

  /** An overdue file with three newer memories placed on it, oldest first, and its job. */
  async function dueWithThree() {
    const file = await overdue(10);
    const ids: string[] = [];
    for (const text of ['Acme pays by card', 'Acme renews in April', 'Acme renews in May']) {
      const memory = await addMemory(fx, `${text} (${serial}).`);
      await addTarget(fx, memory, file.nodeId, { state: 'considered', consideredVersion: 1 });
      ids.push(memory);
    }
    await tick();
    return { ...file, ids, job: jobs(file.nodeId).at(-1) as DraftJob };
  }
  /** The memories of the newest job sent for the file, sorted. */
  const jobMemories = (nodeId: string) => [...(jobs(nodeId).at(-1)?.memoryIds ?? [])].sort();
  const April = {
    change: true,
    title: 'Change the renewal month to April',
    why: 'A newer memory says April',
    edits: [
      { op: 'replace', find: 'Renewal is in March.', with: 'Renewal is in April.', memories: [2] },
    ],
  };

  // Task 201 (F11): the prompt numbers the job's memories, and apply maps number n to the nth
  // memory it reads. A memory forgotten during the call would shift every number after it.
  it('drafts nothing when a memory of the job is forgotten during the call, and checks the file again with the rest', async () => {
    const file = await dueWithThree();
    const [, april, newest] = file.ids as [string, string, string];
    expect(await prepareReverify(fx.deps, file.job)).not.toBeNull(); // the prompt: newest, April, card
    await forget(fx.ctx, fx.asAdmin, { id: newest, reason: 'Not true' });
    await applyReverify(fx.deps, file.job, April, NO_META); // 2 is April in the prompt
    const fixes = await fx.admin.execute(sql`
      select id from improvements where node_id = ${file.nodeId} and origin = 'reverify'`);
    expect(fixes).toEqual([]);
    expect((await getFile(fx.ctx, fx.asA, { path: file.path })).version).toBe(1);
    expect((await meta(file.nodeId)).updated_by).toBe(fx.adminId); // not stamped: still due
    await tick();
    expect(jobMemories(file.nodeId)).toEqual([file.ids[0], april].sort());
  });

  it('makes no call when a memory of the job is gone before it, and checks the file again with the rest', async () => {
    const file = await dueWithThree();
    await forget(fx.ctx, fx.asAdmin, { id: file.ids[0] as string, reason: 'Not true' });
    const calls = fx.provider.calls.length;
    await runDraft(fx.deps, file.job);
    expect(fx.provider.calls.length).toBe(calls);
    expect((await meta(file.nodeId)).updated_by).toBe(fx.adminId);
    await tick();
    expect(jobMemories(file.nodeId)).toEqual(file.ids.slice(1).sort());
  });

  // Task 205 (F24): a file longer than one window was given up for good, with only a log line.
  describe('a file too long for one call', () => {
    // Two windows of at most 40 characters (windowTokens 10), each with "Renewal is in March.".
    const LONG = '# Acme EU\n\nRenewal is in March.\n\n# Acme US\n\nRenewal is in March.\n';
    const small = (over: Record<string, number> = {}) => ({
      ...fx.deps,
      env: {
        ...fx.deps.env,
        LOOP_THRESHOLDS: { ...fx.deps.env.LOOP_THRESHOLDS, windowTokens: 10, ...over },
      },
    });
    const HOLDS = { answer: { change: false, title: '', why: '', edits: [] } };
    const usage = async () =>
      (
        await fx.one<{ n: number }>(sql`
          select count(*)::int as n from model_usage
          where workspace_id = ${fx.kenso} and job_kind = 'reverify'`)
      ).n;

    it('is checked in windows, one metered call each, and renewed when every window holds', async () => {
      const file = await due(LONG);
      fx.provider.script([HOLDS, HOLDS]);
      const calls = fx.provider.calls.length;
      const metered = await usage();
      await runDraft(small(), file.job);
      const sent = fx.provider.calls.slice(calls).map((call) => call.messages[0]?.content ?? '');
      expect(sent).toHaveLength(2);
      expect(sent[0]).toContain('# Acme EU');
      expect(sent[0]).not.toContain('# Acme US');
      expect(sent[1]).toContain('# Acme US');
      expect(sent[1]).not.toContain('# Acme EU');
      expect(await usage()).toBe(metered + 2);
      expect((await meta(file.nodeId)).reviewed_by).toBe(agent);
      expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
        { nodeId: file.nodeId, outcome: 'consistent' },
      ]);
    });

    it('is not renewed when one window gets no usable answer: the check is stamped', async () => {
      const file = await due(LONG);
      fx.provider.script([HOLDS, { text: 'not an answer' }]);
      await runDraft(small(), file.job);
      expect(await meta(file.nodeId)).toMatchObject({ reviewed_by: null, updated_by: agent });
      expect(await checks(file.nodeId)).toEqual([]);
    });

    it("applies each window's edit to its own window, and only replaces", async () => {
      const file = await due(LONG);
      fx.provider.script([
        HOLDS,
        {
          answer: {
            change: true,
            title: 'Change the US renewal month to April',
            why: 'A newer memory says April',
            edits: [
              // In the whole file this passage is there twice; in its window, once.
              {
                op: 'replace',
                find: 'Renewal is in March.',
                with: 'Renewal is in April.',
                memories: [1],
              },
              // Another window may hold it: dropped.
              {
                op: 'insert',
                afterHeading: '# Acme US',
                text: 'Billing is monthly.',
                memories: [1],
              },
            ],
          },
        },
        { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
      ]);
      await runDraft(small(), file.job);
      expect(await getFile(fx.ctx, fx.asA, { path: file.path })).toMatchObject({
        version: 2,
        body: '# Acme EU\n\nRenewal is in March.\n\n# Acme US\n\nRenewal is in April.\n',
      });
      expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
        { nodeId: file.nodeId, outcome: 'fix' },
      ]);
    });

    it('keeps nothing of answers on another version than the one the windows were cut from, and stays due', async () => {
      const file = await due(LONG);
      const prepared = await prepareReverify(small(), file.job);
      expect(prepared).toMatchObject({ fileVersion: 1, windows: [{}, {}] });
      await applyReverify(small(), file.job, [HOLDS.answer, HOLDS.answer], NO_META, 2);
      expect(await meta(file.nodeId)).toMatchObject({ reviewed_by: null, updated_by: fx.adminId });
      expect(await checks(file.nodeId)).toEqual([]);
    });

    it('is given up with a too_large check when it has more windows than one job has time for', async () => {
      const file = await due(LONG);
      // Three calls of 300 seconds fill loop-propose's 900 seconds: no time for two windows.
      const calls = fx.provider.calls.length;
      await runDraft(small({ callTimeoutMs: 300_000 }), file.job);
      expect(fx.provider.calls.length).toBe(calls);
      expect(await meta(file.nodeId)).toMatchObject({ reviewed_by: null, updated_by: agent });
      expect((await checks(file.nodeId)).map((row) => row.detail)).toEqual([
        { nodeId: file.nodeId, outcome: 'too_large' },
      ]);
    });
  });
});

describe('skills and private files (D25)', () => {
  /** An answer that changes March to April, resting on memory 1. */
  const april = {
    answer: {
      change: true,
      title: 'Change the renewal month to April',
      why: 'A newer memory says April',
      edits: [
        {
          op: 'replace',
          find: 'Renewal is in March.',
          with: 'Renewal is in April.',
          memories: [1],
        },
      ],
    },
  };
  /** Makes a file overdue: its review date passed yesterday, and it was reviewed 10 days ago. */
  const makeOverdue = (nodeId: string) =>
    fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, review_by, reviewed_at, updated_by, updated_at)
      values (${nodeId}, ${fx.kenso}, (now() at time zone 'utc')::date - 1, now() - interval '10 days',
              ${fx.adminId}, now() - interval '40 days')`);
  const fixOf = (nodeId: string) =>
    fx.one<{ status: string; drop_reason: string | null; private_to: string | null }>(sql`
      select status, drop_reason, private_to from improvements
      where node_id = ${nodeId} and origin = 'reverify'`);

  it('checks an overdue SKILL.md, and its fix goes through the skill gate', async () => {
    const name = `${++serial}-renewals`;
    const path = `clients/acme/${name}/SKILL.md`;
    const nodeId = await addFile(
      fx,
      path,
      `---\nname: ${name}\ndescription: How we handle renewals.\n---\n${BODY}`,
      fx.asAdmin,
    );
    await makeOverdue(nodeId);
    const memory = await addMemory(fx, `Acme renews in April (${serial}).`);
    await addTarget(fx, memory, nodeId, { state: 'considered', consideredVersion: 1 });
    await tick();
    const job = jobs(nodeId).at(-1);
    expect(job).toEqual({
      workspaceId: fx.kenso,
      kind: 'reverify',
      nodeId,
      privateTo: null,
      memoryIds: [memory],
    });
    // The draft, then the skill check, which finds the new text unsupported.
    fx.provider.script([april, { answer: { supported: false, confidence: 0.9, reason: 'no' } }]);
    await runDraft(fx.deps, job as DraftJob);
    expect(await fixOf(nodeId)).toEqual({
      status: 'dropped',
      drop_reason: 'skill_check',
      private_to: null,
    });
    expect((await getFile(fx.ctx, fx.asA, { path })).version).toBe(1);
  });

  it("checks an overdue private file against its owner's private memories, privately to them", async () => {
    const path = `me/check-${++serial}.md`;
    const nodeId = await addFile(fx, path, BODY);
    await makeOverdue(nodeId);
    const memory = await addMemory(fx, `I moved the Acme renewal to April (${serial}).`, {
      folderId: null,
      owner: fx.a,
    });
    await addTarget(fx, memory, nodeId, { state: 'considered', consideredVersion: 1 });
    await tick();
    const job = jobs(nodeId).at(-1);
    expect(job).toEqual({
      workspaceId: fx.kenso,
      kind: 'reverify',
      nodeId,
      privateTo: fx.a,
      memoryIds: [memory],
    });
    fx.provider.script([april, { answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]);
    await runDraft(fx.deps, job as DraftJob);
    // The private gate applied it to A's own file, and the proposal is A's alone.
    expect(await fixOf(nodeId)).toEqual({
      status: 'accepted',
      drop_reason: null,
      private_to: fx.a,
    });
    expect(await getFile(fx.ctx, fx.asA, { path })).toMatchObject({
      version: 2,
      body: '# Acme\n\nRenewal is in April.\n',
    });
  });

  it('renews an overdue private file with nothing new about it, as a shared one', async () => {
    const nodeId = await addFile(fx, `me/check-${++serial}.md`, BODY);
    await makeOverdue(nodeId);
    await tick();
    expect((await checks(nodeId)).map((row) => row.detail)).toEqual([
      { nodeId, outcome: 'consistent' },
    ]);
    expect((await meta(nodeId)).reviewed_by).toBe(agent);
  });
});
