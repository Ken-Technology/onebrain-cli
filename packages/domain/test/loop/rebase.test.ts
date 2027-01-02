import { existsSync } from 'node:fs';
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import { rebaseProposal } from '../../src/loop/tick/rebase.ts';
import type { DraftJob, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addRestrictedFolder, addTarget } from './propose-helpers.ts';

// The private proposals here are ones made before S-tier task 08: created pending on a shared file.
// The loop now creates them deferred and drops them there (private-fold.test.ts); a pending one
// from before is still rebased until the tick drops it.
vi.mock('../../src/loop/gates/private.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/loop/gates/private.ts')>()),
  privateStatus: () => 'pending',
}));

const BODY = '# Acme\nRenewal is in March.\n\n## Notes\nNothing yet.\n';
const ELSEWHERE = BODY.replace('Nothing yet.', 'Pricing tier: Growth.'); // a person edits another paragraph
const APRIL = { op: 'replace', find: 'Renewal is in March.', with: 'Renewal is in April.' };
const NOTE = { op: 'insert', afterHeading: '## Notes', text: 'Acme confirmed April.' };
const TITLE = 'Change the renewal month to April';
const SAID = 'The sessions say the renewal moved to April.';
// Task 21's policy file: with it, the API role shows a private proposal to its owner only.
const HAS_PRIVATE_POLICY = existsSync(
  new URL('../../../db/sql/78-private-improvements.sql', import.meta.url),
);

let fx: LoopFixture;
let agentId = '';
beforeAll(async () => {
  fx = await loopFixture();
  agentId = await fx.agentId();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from memory_targets`);
  await fx.admin.execute(sql`delete from improvements`);
  await fx.admin.execute(sql`
    delete from audit_events where action like 'loop.propose%' or action in ('loop.supersede', 'loop.rebase')`);
  fx.provider.script([]);
  fx.provider.calls.length = 0;
  fx.sent.length = 0;
});

type SceneOpts = {
  body?: string;
  path?: string;
  folderId?: string | null;
  owner?: string;
  as?: Caller;
  edits?: unknown[];
};

/** A file (in clients/acme unless `path` says otherwise) with three memories waiting on it, and the job the tick would send. */
async function scene(name: string, opts: SceneOpts = {}) {
  const path = opts.path ?? `clients/acme/${name}.md`;
  const nodeId = await addFile(fx, path, opts.body ?? BODY, opts.as ?? fx.asA);
  const memoryIds: string[] = [];
  for (const text of [
    `${name}: moved to April`,
    `${name}: Acme confirmed`,
    `${name}: in the contract`,
  ]) {
    const id = await addMemory(fx, text, { folderId: opts.folderId, owner: opts.owner });
    await addTarget(fx, id, nodeId);
    memoryIds.push(id);
  }
  const job: DraftJob = {
    workspaceId: fx.kenso,
    kind: 'edit',
    nodeId,
    privateTo: opts.owner ?? null,
    memoryIds,
  };
  return { path, nodeId, memoryIds, job, as: opts.as ?? fx.asA };
}

type Stored = {
  id: string;
  status: string;
  base_version: number;
  proposed_by: string;
  private_to: string | null;
  shared_by: string | null;
  citations: { kind: string; ref: string }[];
  title_enc: Buffer;
  why_enc: Buffer;
  new_body_enc: Buffer;
  edits_enc: Buffer | null;
};
const stored = async (nodeId: string) => [
  ...(await fx.admin.execute<Stored>(sql`select * from improvements where node_id = ${nodeId}`)),
];
const one = async (id: string) =>
  (await fx.admin.execute<Stored>(sql`select * from improvements where id = ${id}`))[0] as Stored;
const pendingOn = async (nodeId: string) =>
  (await stored(nodeId)).filter((row) => row.status === 'pending');
const plain = (column: string, rowId: string, bytes: Buffer) =>
  fx.admin.transaction((tx) => decryptField(tx, fx.ctx, fx.kenso, column, rowId, bytes));
const editsOf = async (row: Stored) =>
  JSON.parse(await plain('improvements.edits_enc', row.id, row.edits_enc as Buffer));
/** An edit as a draft of the scene stores it: with the ids of the memories it named (loop task 30). */
const named = (edit: object, s: { memoryIds: string[] }) => ({ ...edit, memories: s.memoryIds });
const setEdits = (id: string, edits: unknown) =>
  fx.admin.transaction(async (tx) => {
    const bytes = Buffer.from(
      await encryptField(tx, fx.ctx, fx.kenso, 'improvements.edits_enc', id, JSON.stringify(edits)),
    );
    await tx.execute(sql`update improvements set edits_enc = ${bytes} where id = ${id}`);
  });
const rows = async (nodeId: string) => [
  ...(await fx.admin.execute<{
    memory_id: string;
    state: string;
    considered_version: number | null;
    improvement_id: string | null;
  }>(
    sql`select memory_id, state, considered_version, improvement_id from memory_targets where node_id = ${nodeId}`,
  )),
];
const audits = async (action: string) => [
  ...(await fx.admin.execute<{
    resource_id: string;
    actor_principal_id: string;
    detail: Record<string, unknown>;
  }>(
    sql`select resource_id, actor_principal_id, detail from audit_events where action = ${action} order by seq`,
  )),
];
const version = async (nodeId: string) =>
  Number(
    (await fx.one<{ v: number }>(sql`select current_version as v from nodes where id = ${nodeId}`))
      .v,
  );
const withThresholds = (over: Record<string, number>): LoopDeps => ({
  ...fx.deps,
  env: { ...fx.deps.env, LOOP_THRESHOLDS: { ...fx.deps.env.LOOP_THRESHOLDS, ...over } },
});

/**
 * A proposal that waits for a person, so the tick may rebase it: a scene whose draft ran, so its
 * edits are stored. The loop leaves no proposal pending in any folder since S-tier task 71 (D1); a
 * rebase acts on the pending ones from before. This fixture has no calibration, so the gate waits
 * and the shared row is still deferred: it is set back to pending here, as such a row stands.
 */
async function waiting(id: string) {
  await fx.admin.execute(sql`
    update improvements set status = 'pending', deferred_reason = null
    where id = ${id} and status = 'deferred'`);
}
async function drafted(name: string, opts: SceneOpts = {}) {
  const s = await scene(name, opts);
  fx.provider.script([
    {
      answer: {
        change: true,
        title: TITLE,
        why: SAID,
        // Every edit names the scene's three memories (loop task 30: an edit that names none is dropped).
        edits: (opts.edits ?? [APRIL]).map((edit) => ({
          memories: [1, 2, 3],
          ...(edit as object),
        })),
      },
    },
  ]);
  await runDraft(fx.deps, s.job);
  const [row] = (await stored(s.nodeId)).filter((one) =>
    ['pending', 'deferred'].includes(one.status),
  );
  if (!row) throw new Error(`${name}: runDraft made no proposal`);
  await waiting(row.id);
  fx.provider.calls.length = 0;
  fx.sent.length = 0;
  return { ...s, id: row.id };
}
/** A person writes version 2 of the scene's file. */
const moved = (s: { path: string; as: Caller }, body: string) =>
  putFile(fx.ctx, s.as, { path: s.path, body, baseVersion: 1 });
const tick = async (deps: LoopDeps = fx.deps) => settleProposals(deps, await fx.state());
/** The proposal went the old way: superseded as stale, nothing new, its memories waiting. */
async function expectOldWay(s: { id: string; nodeId: string }, reason = 'stale') {
  const all = await stored(s.nodeId);
  expect(all.map((row) => [row.id, row.status])).toEqual([[s.id, 'superseded']]);
  expect(await audits('loop.rebase')).toEqual([]);
  expect(await audits('loop.supersede')).toEqual([
    { resource_id: s.id, actor_principal_id: agentId, detail: { reason } },
  ]);
  expect(fx.provider.calls).toHaveLength(0);
}

describe('the edits of a draft are kept', () => {
  it('adds improvements.edits_enc as a nullable bytea the loop role reads and writes and never deletes', async () => {
    const [column] = await fx.admin.execute(sql`
      select data_type, is_nullable from information_schema.columns
       where table_schema = 'public' and table_name = 'improvements' and column_name = 'edits_enc'`);
    expect({ ...column }).toEqual({ data_type: 'bytea', is_nullable: 'YES' });
    const [can] = await fx.admin.execute(sql`
      select has_column_privilege('onebrain_loop', 'improvements', 'edits_enc', 'select') as r,
             has_column_privilege('onebrain_loop', 'improvements', 'edits_enc', 'update') as w,
             has_table_privilege('onebrain_loop', 'improvements', 'delete') as d`);
    expect({ ...can }).toEqual({ r: true, w: true, d: false });
  });

  it('stores what applyEdits applied, in order, encrypted, and nothing for a proposal made without edits', async () => {
    const lost = { op: 'replace', find: 'No such passage.', with: 'Gone.' };
    const s = await drafted('keep', { edits: [APRIL, lost, NOTE] });
    expect(await editsOf(await one(s.id))).toEqual([named(APRIL, s), named(NOTE, s)]);
    const [raw] = await fx.admin.execute<{ raw: string }>(
      sql`select encode(edits_enc, 'escape') as raw from improvements where id = ${s.id}`,
    );
    expect(raw?.raw).not.toMatch(/April|Renewal|replace/);

    const other = await scene('keep-none');
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId: other.nodeId,
        baseVersion: 1,
        title: TITLE,
        why: SAID,
        newBody: BODY.replace('March', 'April'),
        memoryIds: other.memoryIds,
        privateTo: null,
      }),
    );
    expect((await one(made.improvementId)).edits_enc).toBeNull();
  });
});

describe('a stale proposal whose edits still fit is rebased (rules 3 to 6, 8, 9)', () => {
  it('replaces it by one on the new version with the same title, why, edits and citations, and calls no model', async () => {
    const s = await drafted('fit');
    const before = await one(s.id);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(0); // nothing is left to be drafted again

    const all = await stored(s.nodeId);
    expect(all.map((row) => row.status).sort()).toEqual(['pending', 'superseded']);
    expect((await one(s.id)).status).toBe('superseded');
    const [after] = (await pendingOn(s.nodeId)) as [Stored];
    expect(after.id).not.toBe(s.id);
    expect(after).toMatchObject({
      base_version: 2,
      proposed_by: agentId,
      private_to: null,
      shared_by: null,
    });
    expect(await plain('improvements.new_body_enc', after.id, after.new_body_enc)).toBe(
      ELSEWHERE.replace('March', 'April'),
    );
    for (const column of ['title_enc', 'why_enc'] as const) {
      expect(await plain(`improvements.${column}`, after.id, after[column])).toBe(
        await plain(`improvements.${column}`, before.id, before[column]),
      );
    }
    expect(after.citations).toEqual(before.citations);
    expect(await editsOf(after)).toEqual([named(APRIL, s)]);
    // The proposal keeps its age, compared in SQL: memories that waited before the rebase still count toward "replaced".
    const [age] = await fx.admin.execute<{ same: boolean }>(sql`
      select (select created_at from improvements where id = ${after.id})
           = (select created_at from improvements where id = ${s.id}) as same`);
    expect(age?.same).toBe(true);
    expect(await version(s.nodeId)).toBe(2); // nothing is published

    expect(await rows(s.nodeId)).toEqual(
      expect.arrayContaining(
        s.memoryIds.map((memory_id) => ({
          memory_id,
          state: 'cited',
          considered_version: null,
          improvement_id: after.id,
        })),
      ),
    );
    expect(await audits('loop.rebase')).toEqual([
      {
        resource_id: after.id,
        actor_principal_id: agentId,
        detail: {
          nodeId: s.nodeId,
          from: s.id,
          fromVersion: 1,
          toVersion: 2,
          edits: 1,
          memories: 3,
          private: false,
        },
      },
    ]);
    expect(await audits('loop.supersede')).toEqual([
      { resource_id: s.id, actor_principal_id: agentId, detail: { reason: 'replaced' } },
    ]);
    expect((await audits('loop.propose')).map((event) => event.resource_id)).toEqual([
      s.id,
      after.id,
    ]);
    expect((await audits('loop.propose'))[1]?.detail).toMatchObject({
      kind: 'edit',
      memories: 3,
      editsApplied: 1,
      editsDropped: 0,
      editsDroppedForMark: 0,
    });
    const [log] = await fx.admin.execute<{ all: string }>(
      sql`select string_agg(detail::text, ' ') as all from audit_events where action like 'loop.%'`,
    );
    expect(log?.all).not.toMatch(/April|renewal/i);
    expect(fx.provider.calls).toHaveLength(0);
    // The person's own write queued its chunk job; the rebase queued nothing.
    expect(fx.sent.filter((job) => job.name.startsWith('loop-'))).toEqual([]);

    expect(await tick()).toBe(0); // a second tick finds nothing to do
    expect(await stored(s.nodeId)).toHaveLength(2);
  });

  it("carries a stored edit's unknown fields over unchanged (task 30 adds `memories`)", async () => {
    const s = await drafted('fields');
    const kept = [{ ...APRIL, memories: [s.memoryIds[0]] }];
    await setEdits(s.id, kept);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(0);
    const [after] = (await pendingOn(s.nodeId)) as [Stored];
    expect(await editsOf(after)).toEqual(kept);
  });

  it('rebases while the loop is paused: no call is needed', async () => {
    const s = await drafted('paused');
    await moved(s, ELSEWHERE);
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = 'cap' where workspace_id = ${fx.kenso}`,
    );
    try {
      expect(await tick()).toBe(0);
      expect(await pendingOn(s.nodeId)).toHaveLength(1);
      expect(await audits('loop.rebase')).toHaveLength(1);
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`,
      );
    }
  });

  it('rebases a private proposal the same way, and it stays private', async () => {
    const s = await drafted('mine', { folderId: null, owner: fx.a });
    expect((await one(s.id)).private_to).toBe(fx.a);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(0);
    const [after] = (await pendingOn(s.nodeId)) as [Stored];
    expect(after).toMatchObject({ private_to: fx.a, shared_by: null, base_version: 2 });
    expect(after.id).not.toBe(s.id);
    expect((await audits('loop.rebase'))[0]?.detail).toMatchObject({ private: true, from: s.id });
  });

  it.runIf(HAS_PRIVATE_POLICY)('shows a rebased private proposal to its owner only', async () => {
    const s = await drafted('mine-only', { folderId: null, owner: fx.a });
    await moved(s, ELSEWHERE);
    await tick();
    const [after] = (await pendingOn(s.nodeId)) as [Stored];
    expect((await getImprovement(fx.ctx, fx.asA, { id: after.id })).status).toBe('pending');
    for (const other of [fx.asB, fx.asAdmin]) {
      await expect(getImprovement(fx.ctx, other, { id: after.id })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
  });

  it('shows the rebased proposal to the readers of the file only, and its edits without the stored memory ids', async () => {
    const vault = await addRestrictedFolder(fx, 'vault'); // only workspace admins read it
    const s = await drafted('vault-plan', {
      path: 'vault/plan.md',
      folderId: vault,
      as: fx.asAdmin,
    });
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(0);
    const [after] = (await pendingOn(s.nodeId)) as [Stored];
    const seen = await getImprovement(fx.ctx, fx.asAdmin, { id: after.id });
    expect(seen.newBody).toBe(ELSEWHERE.replace('March', 'April'));
    // Task 30 returns the applied edits with the quotes the reader may read, never the stored ids.
    expect(seen.edits).toMatchObject([APRIL]);
    expect(seen.edits?.[0]?.quotes.map((quote) => quote.memoryId)).toEqual(s.memoryIds);
    expect(Object.keys(seen).filter((key) => /edits/i.test(key))).toEqual(['edits']);
    expect(JSON.stringify(seen.edits)).not.toContain('"memories"');
    for (const outsider of [fx.asA, fx.asB]) {
      await expect(getImprovement(fx.ctx, outsider, { id: after.id })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
  });
});

describe('a stale proposal that cannot be rebased goes the old way (rules 3, 4, 7)', () => {
  const unfit: [string, unknown[], string][] = [
    [
      'the passage was rewritten',
      [APRIL],
      BODY.replace('Renewal is in March.', 'Renewal is in May.'),
    ],
    ['the passage now stands twice', [APRIL], `${BODY}\nRenewal is in March.\n`],
    ['the heading of an insert is gone', [NOTE], BODY.replace('## Notes', '## Open points')],
    ['one of two edits no longer fits', [APRIL, NOTE], BODY.replace('## Notes', '## Open points')],
  ];
  it.each(unfit)(
    'when %s: superseded as stale, its memories wait again',
    async (name, edits, body) => {
      const s = await drafted(`unfit-${unfit.findIndex((row) => row[0] === name)}`, { edits });
      await moved(s, body);
      expect(await tick()).toBe(1);
      await expectOldWay(s);
      expect(
        (await rows(s.nodeId)).every(
          (row) => row.state === 'waiting' && row.improvement_id === null,
        ),
      ).toBe(true);
    },
  );

  it('never rebases a proposal with no stored edits', async () => {
    const s = await drafted('no-edits');
    await fx.admin.execute(sql`update improvements set edits_enc = null where id = ${s.id}`);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    await expectOldWay(s);
  });

  it('never rebases a proposal its owner shared', async () => {
    const s = await drafted('shared');
    await fx.admin.execute(sql`update improvements set shared_by = ${fx.a} where id = ${s.id}`);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    await expectOldWay(s);
  });

  it('restricted wins: evidence a reader of the file may not read is superseded, never rebased', async () => {
    const secret = await addRestrictedFolder(fx, 'secret-rebase');
    const s = await drafted('plan', {
      path: 'secret-rebase/plan.md',
      folderId: secret,
      as: fx.asAdmin,
    });
    // a@test gets view on the file alone: the file now has a reader the folder's memories are hidden from.
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${s.nodeId}, 'principal', ${fx.a}, 'view')`);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    await expectOldWay(s);
    expect(await rows(s.nodeId)).toEqual([]); // a memory that may not feed the file does not wait on it
  });

  it('replaced still redrafts: with redraftAfter new memories waiting it is superseded, not rebased', async () => {
    const s = await drafted('more');
    for (const text of ['more: May now', 'more: May confirmed', 'more: May in the contract']) {
      await addTarget(fx, await addMemory(fx, text), s.nodeId); // made after the proposal
    }
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    await expectOldWay(s);
    expect((await rows(s.nodeId)).filter((row) => row.state === 'waiting')).toHaveLength(6);
  });

  it('in a direct folder: a skill is rebased and stays pending, an ordinary file is left to the draft path', async () => {
    const skillBody =
      '---\nname: pricing\ndescription: How to answer pricing questions\n---\n# Pricing\nQuote the Growth tier first.\n\n## Notes\nNothing yet.\n';
    const skill = await drafted('skill', {
      path: 'clients/acme/skills/pricing/SKILL.md',
      body: skillBody,
      edits: [
        {
          op: 'replace',
          find: 'Quote the Growth tier first.',
          with: 'Quote the Scale tier first.',
        },
      ],
    });
    const file = await drafted('direct-file');
    await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
    try {
      await moved(skill, skillBody.replace('Nothing yet.', 'Ask for the seat count.'));
      await moved(file, ELSEWHERE);
      expect(await tick()).toBe(1);
      const [rebased] = (await pendingOn(skill.nodeId)) as [Stored];
      expect(rebased).toMatchObject({ base_version: 2 });
      expect(await plain('improvements.new_body_enc', rebased.id, rebased.new_body_enc)).toBe(
        skillBody.replace('Growth', 'Scale').replace('Nothing yet.', 'Ask for the seat count.'),
      );
      expect(await version(skill.nodeId)).toBe(2); // not applied: a skill waits for a person
      expect((await stored(file.nodeId)).map((row) => row.status)).toEqual(['superseded']);
      expect(await version(file.nodeId)).toBe(2);
      expect((await audits('loop.rebase')).map((event) => event.detail.nodeId)).toEqual([
        skill.nodeId,
      ]);
    } finally {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'inherit' where id = ${fx.folderId}`,
      );
    }
  });

  it('does not rebase onto a file too long to draft', async () => {
    const s = await drafted('long');
    await moved(s, ELSEWHERE);
    expect(await tick(withThresholds({ windowTokens: 10 }))).toBe(1); // 40 characters: the file has more
    await expectOldWay(s);
  });

  it('does not rebase an edit whose text the redactor would change today', async () => {
    const s = await drafted('mask');
    const address = ['jo', 'example.com'].join('@'); // built here, never a literal
    await setEdits(s.id, [{ ...APRIL, with: `Renewal is in April, ask ${address}.` }]);
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    await expectOldWay(s);
  });

  it('does not rebase when a cited memory is no longer live', async () => {
    const s = await drafted('dead');
    await fx.admin.execute(
      sql`update memories set valid_to = now() - interval '1 minute' where id = ${s.memoryIds[0]}`,
    );
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    // Outdated comes before stale (loop task 38): such a proposal is never even tried as a rebase.
    await expectOldWay(s, 'outdated');
  });

  it('a rebase that throws is rolled back whole, and the proposal is superseded the old way', async () => {
    const s = await drafted('broken');
    await fx.admin.execute(
      sql`update improvements set edits_enc = '\\x0102'::bytea where id = ${s.id}`,
    );
    await moved(s, ELSEWHERE);
    expect(await tick()).toBe(1);
    await expectOldWay(s);
  });

  it('rebaseProposal leaves a proposal that is not stale, and one a person decided, alone', async () => {
    const s = await drafted('decided');
    const call = () =>
      withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
        rebaseProposal(tx, fx.deps, agent, { id: s.id, node_id: s.nodeId }),
      );
    expect(await call()).toBe(false); // the file did not move
    await moved(s, ELSEWHERE);
    await fx.admin.execute(sql`update improvements set status = 'dismissed' where id = ${s.id}`);
    expect(await call()).toBe(false);
    expect((await stored(s.nodeId)).map((row) => row.status)).toEqual(['dismissed']);
    expect(await audits('loop.rebase')).toEqual([]);
  });
});
