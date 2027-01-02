import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, type Db, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { restrictedEvidence } from '../../src/loop/hooks/evidence-check.ts';
import { settleImprovement } from '../../src/loop/hooks/settle.ts';
import { getMemory } from '../../src/memories/get.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, lifecycleFixture, pgCode } from './lifecycle-fixture.ts';

const ACME = { folder: 'clients/acme' };
let fx: Fixture;
beforeAll(async () => {
  fx = await lifecycleFixture();
});
afterAll(() => fx?.close());

const settle = (db: Db, caller: Caller, id: string, outcome: string) =>
  withPrincipal(db, caller, async (tx) => {
    const rows = await tx.execute<{ n: number }>(
      sql`select settle_improvement(${id}::uuid, ${outcome}) as n`,
    );
    return rows[0]?.n;
  });
/** The check as the tick runs it. */
const restricted = (id: string) => withLoop(fx.loop, fx.ws, (tx) => restrictedEvidence(tx, id));

describe('accept', () => {
  it('sets the cited memories accepted and their rows cited, for a reviewer who can only read them', async () => {
    const node = await fx.file('clients/acme/accept.md');
    await fx.grant('clients/acme/accept.md', 'principal', fx.asC.principalId, 'edit');
    const cited = await fx.memories(3, ACME);
    const [uncited] = await fx.memories(1, ACME);
    await fx.target(uncited as string, node);
    const id = await fx.propose('clients/acme/accept.md', cited);
    // c reads the folder's memories and may not change them: this is why the function is a definer.
    expect(
      await pgCode(
        withPrincipal(fx.app, fx.asC, (tx) =>
          tx.execute(sql`update memories set status = 'accepted' where id = ${cited[0]}`),
        ),
      ),
    ).toBe('OB403');
    const { file } = await acceptImprovement(fx.ctx, fx.asC, { id });
    expect(file?.version).toBe(2); // file is null only when the private hook did the accept
    for (const memoryId of cited) {
      expect(await fx.memoryStatus(memoryId)).toBe('accepted');
      expect(await fx.row(memoryId, node)).toMatchObject({ state: 'cited', improvement_id: id });
    }
    expect(await fx.memoryStatus(uncited as string)).toBe('unreviewed');
    expect(await fx.row(uncited as string, node)).toMatchObject({
      state: 'waiting',
      improvement_id: null,
    });
  });

  it('does not bring back a retired memory', async () => {
    await fx.file('clients/acme/retired.md');
    const cited = await fx.memories(2, ACME);
    await fx.seed`update memories set status = 'retired', valid_to = now() where id = ${cited[0] as string}`;
    const id = await fx.propose('clients/acme/retired.md', cited);
    // Core's accept refuses such a proposal before it writes anything (loop task 38).
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'outdated',
    });
    expect(await fx.memoryStatus(cited[0] as string)).toBe('retired');
    expect(await fx.memoryStatus(cited[1] as string)).toBe('unreviewed');
    // A forget that commits after the accept's check still meets settle_improvement, which leaves
    // a retired memory as it is.
    await fx.seed`update improvements set status = 'accepted', decided_by = ${fx.asA.principalId},
                    decided_at = now() where id = ${id}`;
    await withPrincipal(fx.app, fx.asA, (tx) => settleImprovement(tx, id, 'accepted'));
    expect(await fx.memoryStatus(cited[0] as string)).toBe('retired');
    expect(await fx.memoryStatus(cited[1] as string)).toBe('accepted');
  });

  it("leaves the memories alone when the improvement is not the loop's", async () => {
    const node = await fx.file('clients/acme/agent.md');
    const [memoryId] = await fx.memories(1, ACME);
    await fx.target(memoryId as string, node);
    const id = await fx.propose('clients/acme/agent.md', [memoryId as string], { by: fx.asAgent });
    await acceptImprovement(fx.ctx, fx.asA, { id });
    expect(await fx.memoryStatus(memoryId as string)).toBe('unreviewed');
    expect(await fx.row(memoryId as string, node)).toMatchObject({ state: 'waiting' });
  });
});

describe('dismiss', () => {
  it('sets the rows considered at the current version and leaves the memories unreviewed', async () => {
    const node = await fx.file('clients/acme/dismiss.md');
    const cited = await fx.memories(3, ACME);
    const id = await fx.propose('clients/acme/dismiss.md', cited);
    await dismissImprovement(fx.ctx, fx.asA, { id });
    for (const memoryId of cited) {
      expect(await fx.memoryStatus(memoryId)).toBe('unreviewed');
      expect(await fx.row(memoryId, node)).toMatchObject({
        state: 'considered',
        improvement_id: null,
        considered_version: 1,
      });
    }
  });
});

describe('settle_improvement', () => {
  it('refuses an outcome that is not the status, a caller who did not decide, and a word it does not know', async () => {
    await fx.file('clients/acme/refuse.md');
    const cited = await fx.memories(1, ACME);
    const id = await fx.propose('clients/acme/refuse.md', cited);
    expect(await pgCode(settle(fx.app, fx.asA, id, 'accepted'))).toBe('OB403'); // still pending
    await acceptImprovement(fx.ctx, fx.asA, { id });
    expect(await pgCode(settle(fx.app, fx.asB, id, 'accepted'))).toBe('OB403'); // b did not decide
    expect(await pgCode(settle(fx.app, fx.asA, id, 'dismissed'))).toBe('OB403'); // it was accepted
    expect(await pgCode(settle(fx.app, fx.asA, id, 'superseded'))).toBe('OB403');
    expect(await settle(fx.app, fx.asA, id, 'accepted')).toBe(1); // the decider, again: same result
  });

  it('answers 0 for an unknown id and from another workspace, and changes nothing', async () => {
    await fx.file('clients/acme/elsewhere.md');
    const cited = await fx.memories(1, ACME);
    const id = await fx.propose('clients/acme/elsewhere.md', cited);
    await fx.seed`update improvements set status = 'accepted', decided_by = ${fx.asA.principalId} where id = ${id}`;
    const outsider = testCaller({ principalId: fx.asA.principalId, workspaceId: fx.otherWs });
    expect(await settle(fx.app, outsider, id, 'accepted')).toBe(0);
    expect(await settle(fx.app, fx.asA, randomUUID(), 'accepted')).toBe(0);
    expect(await fx.memoryStatus(cited[0] as string)).toBe('unreviewed');
  });

  it('accepts the loop agent as the decider inside withLoop, as a direct apply calls it', async () => {
    const node = await fx.file('clients/acme/direct.md');
    const cited = await fx.memories(2, ACME);
    const id = await fx.propose('clients/acme/direct.md', cited);
    expect(
      await pgCode(withLoop(fx.loop, fx.ws, (tx) => settleImprovement(tx, id, 'accepted'))),
    ).toBe('OB403');
    await fx.seed`update improvements set status = 'accepted', decided_by = ${fx.agentId}, decided_at = now() where id = ${id}`;
    await withLoop(fx.loop, fx.ws, (tx) => settleImprovement(tx, id, 'accepted'));
    for (const memoryId of cited) {
      expect(await fx.memoryStatus(memoryId)).toBe('accepted');
      expect(await fx.row(memoryId, node)).toMatchObject({ state: 'cited', improvement_id: id });
    }
  });
});

describe('the evidence check', () => {
  it('answers 409 evidence_restricted once a person is granted on the file alone, and changes nothing', async () => {
    await fx.file('clients/acme/grant.md');
    const cited = await fx.memories(3, ACME);
    const id = await fx.propose('clients/acme/grant.md', cited);
    expect(await restricted(id)).toEqual([]);
    await fx.grant('clients/acme/grant.md', 'principal', fx.asB.principalId, 'view');
    expect(await restricted(id)).toEqual([...cited].sort());
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'evidence_restricted',
      message: 'A source of this proposal is no longer visible to everyone who can read the file',
      extra: {}, // the answer names no memory, folder or person
    });
    expect(await fx.statusOf(id)).toBe('pending');
    expect(await fx.version('clients/acme/grant.md')).toBe(1);
    expect(await fx.memoryStatus(cited[0] as string)).toBe('unreviewed');
    expect(await fx.audits(id, 'improvement.accept')).toHaveLength(0);
  });

  it('names only the memory that fails', async () => {
    await fx.file('clients/acme/mixed.md');
    const [inAcme] = await fx.memories(1, ACME);
    const [inNotes] = await fx.memories(1, { folder: 'notes' }); // every member reads notes
    const id = await fx.propose('clients/acme/mixed.md', [inAcme as string, inNotes as string]);
    await fx.grant('clients/acme/mixed.md', 'principal', fx.asB.principalId, 'view');
    expect(await restricted(id)).toEqual([inAcme]);
  });

  it("does not check an improvement that is not the loop's", async () => {
    await fx.file('clients/acme/agent-grant.md');
    const cited = await fx.memories(1, ACME);
    const id = await fx.propose('clients/acme/agent-grant.md', cited, { by: fx.asAgent });
    await fx.grant('clients/acme/agent-grant.md', 'principal', fx.asB.principalId, 'view');
    expect(await restricted(id)).toEqual([]);
    const { improvement } = await acceptImprovement(fx.ctx, fx.asA, { id });
    expect(improvement.status).toBe('accepted');
  });

  it('counts a cited memory that is gone as restricted', async () => {
    const node = await fx.file('clients/acme/gone.md');
    const [kept, gone] = (await fx.memories(2, ACME)) as [string, string];
    const id = await fx.propose('clients/acme/gone.md', [kept, gone]);
    expect(await restricted(id)).toEqual([]);
    await fx.seed`delete from memories where id = ${gone}`; // its memory_targets row goes with it
    expect(await fx.row(gone, node)).toBeUndefined();
    expect(await restricted(id)).toEqual([gone]);
    // Task 26: a proposal citing a memory nobody can read shows to nobody, so the accept is 404
    // before the evidence check runs. The tick still supersedes it as restricted.
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it("private_to: only that person's private memories, and only while they can read the file", async () => {
    const a = fx.asA.principalId;
    const [mine] = await fx.memories(1, { owner: a });
    const [theirs] = await fx.memories(1, { owner: fx.asB.principalId });
    const [shared] = await fx.memories(1, ACME);
    await fx.file('clients/acme/private-ok.md');
    await fx.file('clients/acme/private-mixed.md');
    const ok = await fx.propose('clients/acme/private-ok.md', [mine as string], { privateTo: a });
    const mixed = await fx.propose(
      'clients/acme/private-mixed.md',
      [mine, theirs, shared] as string[],
      { privateTo: a },
    );
    expect(await restricted(ok)).toEqual([]);
    expect(await restricted(mixed)).toEqual([theirs, shared].sort());
    await fx.seed`delete from group_members where group_id = ${fx.teamId} and principal_id = ${a}`;
    try {
      expect(await restricted(ok)).toEqual([mine]); // a can no longer read the file
    } finally {
      await fx.seed`insert into group_members (workspace_id, group_id, principal_id) values (${fx.ws}, ${fx.teamId}, ${a})`;
    }
  });

  it("shared_by: that person's private memories pass for this proposal, and for no other", async () => {
    const a = fx.asA.principalId;
    const [mine] = await fx.memories(1, { owner: a });
    const [theirs] = await fx.memories(1, { owner: fx.asB.principalId });
    const [shared] = await fx.memories(1, ACME);
    await fx.file('clients/acme/shared-ok.md');
    await fx.file('clients/acme/shared-other.md');
    await fx.file('clients/acme/ordinary.md');
    const ok = await fx.propose('clients/acme/shared-ok.md', [mine, shared] as string[], {
      sharedBy: a,
    });
    const other = await fx.propose('clients/acme/shared-other.md', [mine, theirs] as string[], {
      sharedBy: a,
    });
    const ordinary = await fx.propose('clients/acme/ordinary.md', [mine, shared] as string[]);
    expect(await restricted(ok)).toEqual([]);
    expect(await restricted(other)).toEqual([theirs]);
    expect(await restricted(ordinary)).toEqual([mine]); // a private memory feeds nothing shared
  });

  it('a reviewer accepts a shared_by proposal: the private memory is accepted and still hidden from them', async () => {
    const a = fx.asA.principalId;
    const [mine] = await fx.memories(1, { owner: a });
    await fx.file('clients/acme/consent.md');
    const id = await fx.propose('clients/acme/consent.md', [mine as string], { sharedBy: a });
    await acceptImprovement(fx.ctx, fx.asAdmin, { id });
    expect(await fx.memoryStatus(mine as string)).toBe('accepted');
    await expect(getMemory(fx.ctx, fx.asAdmin, { id: mine as string })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('tells nothing about a proposal from another workspace', async () => {
    await fx.file('clients/acme/wall.md');
    const cited = await fx.memories(1, ACME);
    const id = await fx.propose('clients/acme/wall.md', cited);
    await fx.grant('clients/acme/wall.md', 'principal', fx.asB.principalId, 'view');
    const outsider = testCaller({ principalId: fx.asA.principalId, workspaceId: fx.otherWs });
    expect(await withPrincipal(fx.app, outsider, (tx) => restrictedEvidence(tx, id))).toEqual([]);
  });
});

describe('the functions', () => {
  it('can run again, are pinned, and are granted by name to the roles that call them', async () => {
    const path = new URL('../../../db/sql/77-settle-improvement.sql', import.meta.url);
    await fx.seed.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner');
      await tx.unsafe(readFileSync(path, 'utf8'));
    });
    const rows = await fx.seed`
      select p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) as owner,
             has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('cited_memory_ids', 'drop_restricted_targets', 'restricted_evidence', 'settle_improvement')
       order by p.proname`;
    const pinned = { prosecdef: true, proconfig: ['search_path=public, pg_temp'] };
    const common = { owner: 'onebrain_owner', open: false, worker: false };
    expect(rows.map((r) => ({ ...r }))).toMatchObject([
      { proname: 'cited_memory_ids', ...common, prosecdef: false, app: false, loop: false },
      { proname: 'drop_restricted_targets', ...common, ...pinned, app: false, loop: true },
      { proname: 'restricted_evidence', ...common, ...pinned, app: true, loop: true },
      { proname: 'settle_improvement', ...common, ...pinned, app: true, loop: true },
    ]);
  });

  it('refuse the roles that were not granted', async () => {
    const id = randomUUID();
    const call = (db: Db, text: string) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${fx.ws}, true)`);
        return tx.execute(sql.raw(text));
      });
    expect(await pgCode(call(fx.worker, `select restricted_evidence('${id}')`))).toBe('42501');
    expect(await pgCode(call(fx.worker, `select settle_improvement('${id}', 'accepted')`))).toBe(
      '42501',
    );
    expect(await pgCode(call(fx.app, `select drop_restricted_targets('${id}')`))).toBe('42501');
    expect(await pgCode(call(fx.worker, `select drop_restricted_targets('${id}')`))).toBe('42501');
    expect(await pgCode(call(fx.loop, `select drop_restricted_targets('${id}')`))).toBeNull();
  });
});
