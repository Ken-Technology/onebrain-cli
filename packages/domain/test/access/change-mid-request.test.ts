// DEV-35560: a change to access made through the API while another request is open holds for that
// request's next statement. The request keeps its readable folders from one statement to the next
// (packages/db/sql/440-readable-until-access-changes.sql), so each change here has to end what it
// kept: a grant taken back or given, a person out of a group or out of the workspace, a folder moved
// (move_subtree, a definer function) and a rule's people changed, which no kept set ever decided.
// What the database does for each kind of statement is in
// packages/db/test/readable-until-access-changes.test.ts.
import { type Caller, type Tx, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteGrant, putGrant } from '../../src/grants/grants.ts';
import { removeGroupMember } from '../../src/identity/groups.ts';
import { removeMember } from '../../src/identity/members.ts';
import { changeAudience, createRule, decideMemoryAccess } from '../../src/index.ts';
import { moveNode } from '../../src/tree/move.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';

let fx: Fixture;
// a: an editor in the group acme-team, which may edit the restricted clients/acme.
// b: an editor with no grant. c: a viewer with a grant to view clients/acme.
beforeAll(async () => {
  fx = await lifecycleFixture();
  await fx.file('plans/q1.md', 'Plans');
});
afterAll(() => fx?.close());

const ACME = ['clients/acme', 'clients/acme/overview.md'];
const PLANS = ['plans', 'plans/q1.md'];
/** The shared paths the caller reads now, of those the tests change. */
const paths = async (tx: Tx) =>
  (
    await tx.execute<{ path: string }>(sql`
      select path from nodes
       where visibility = 'workspace' and (path like 'clients/acme%' or path like '%plans%')
       order by path`)
  ).map((row) => row.path);

/** What the caller's open request reads before and after another request makes `change`. */
const around = <T = string[]>(
  caller: Caller,
  change: () => Promise<unknown>,
  read: (tx: Tx) => Promise<T> = paths as (tx: Tx) => Promise<T>,
) =>
  withPrincipal(fx.app, caller, async (tx) => {
    const before = await read(tx);
    await change();
    return { before, after: await read(tx), again: await read(tx) };
  });

describe('a change to access while another request is open counts for its next statement', () => {
  it('a grant taken back, and one given', async () => {
    const taken = await around(fx.asC, () =>
      deleteGrant(fx.ctx, fx.asAdmin, { path: 'clients/acme', principal: 'c@test' }),
    );
    expect(taken).toEqual({ before: [...ACME, ...PLANS], after: PLANS, again: PLANS });
    const given = await around(fx.asC, () =>
      putGrant(fx.ctx, fx.asAdmin, { path: 'clients/acme', principal: 'c@test', role: 'view' }),
    );
    expect(given).toEqual({
      before: PLANS,
      after: [...ACME, ...PLANS],
      again: [...ACME, ...PLANS],
    });
  });

  it('a person taken out of a group', async () => {
    const left = await around(fx.asA, () =>
      removeGroupMember(fx.ctx, fx.asAdmin, { id: fx.teamId, principalId: fx.asA.principalId }),
    );
    expect(left).toEqual({ before: [...ACME, ...PLANS], after: PLANS, again: PLANS });
  });

  it('a folder moved under one the caller may not read', async () => {
    const moved = await around(fx.asB, () =>
      moveNode(fx.ctx, fx.asAdmin, { path: 'plans', to: 'clients/acme/plans' }),
    );
    expect(moved).toEqual({ before: PLANS, after: [], again: [] });
    // And back out: the folder is theirs to read again from the statement after the move.
    const back = await around(fx.asB, () =>
      moveNode(fx.ctx, fx.asAdmin, { path: 'clients/acme/plans', to: 'plans' }),
    );
    expect(back).toEqual({ before: [], after: PLANS, again: PLANS });
  });

  it("a rule's people changed", async () => {
    const rule = await createRule(fx.ctx, fx.asAdmin, {
      sentence: 'What people are paid',
      principalIds: [fx.asA.principalId],
      groupIds: [],
    });
    await fx.seed`update access_rules set state = 'active', activated_at = now() where id = ${rule.id}`;
    const memory = await fx.memory({ folder: 'notes' });
    await withLoop(fx.loop, fx.ws, (tx) =>
      decideMemoryAccess(tx, {
        memoryId: memory,
        verdict: { ruleIds: [rule.id], unsure: false },
        personId: null,
        dedupeKey: memory,
      }),
    );
    const sees = async (tx: Tx) =>
      (await tx.execute(sql`select 1 from memories where id = ${memory}`)).length === 1;
    const to = (caller: Caller) => ({ principalIds: [caller.principalId], groupIds: [] });
    const change = (caller: Caller) => () =>
      changeAudience(fx.ctx, fx.asAdmin, rule.id, to(caller));
    expect(await around(fx.asA, change(fx.asB), sees)).toEqual({
      before: true,
      after: false,
      again: false,
    });
    expect(await around(fx.asA, change(fx.asA), sees)).toEqual({
      before: false,
      after: true,
      again: true,
    });
  });

  // Last: it takes b out of the workspace for good.
  it('a person removed from the workspace', async () => {
    const removed = await around(fx.asB, () =>
      removeMember(fx.ctx, fx.asAdmin, { principalId: fx.asB.principalId }),
    );
    expect(removed).toEqual({ before: PLANS, after: [], again: [] });
  });
});
