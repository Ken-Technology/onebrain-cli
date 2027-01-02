// Loop task 39, finding B9: a key limited to a path prefix does not read a loop proposal drawn
// from memories outside its prefix. And finding B3: the loop's own agent cannot be deleted.

import { randomUUID } from 'node:crypto';
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deleteAgent } from '../../src/agents/agents.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { getLoopSettings, putLoopSettings } from '../../src/loop/settings.ts';
import { testCaller } from '../helpers.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

// The private proposals here are ones made before S-tier task 08: created pending on a shared file,
// for their owner to share. The loop now creates them deferred and drops them there
// (private-fold.test.ts).
vi.mock('../../src/loop/gates/private.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/loop/gates/private.ts')>()),
  privateStatus: () => 'pending',
}));

const BODY = '# Acme\nRenewal is in March.';
const NEW_BODY = '# Acme\nRenewal is in April.';

let fx: LoopFixture;
let notesId = '';
let clientsKey: Caller; // a@test's agent, its key limited to clients
let wholeKey: Caller; // the same agent, a key with no prefix
let notesKey: Caller; // the same agent, a key limited to notes
const ids = {
  fromNotes: '', // on a file in clients/acme, drawn from notes/
  fromAcme: '', // on a file in clients/acme, drawn from clients/acme
  mixed: '', // drawn from both
  shared: '', // a@test's private proposal, shared by accepting it
  mine: '', // a@test's private proposal, not shared
  byAgent: '', // the agent's own proposal: its own text, not the loop's
};

beforeAll(async () => {
  // The loop on; clients/acme open, under the root's review policy; a@test and b@test editors.
  fx = await loopFixture();
  notesId = (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, null, 'folder', 'notes', 'notes', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
      returning id`)
  ).id;
  const agent = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  const key = (pathPrefix: string | null): Caller =>
    testCaller({
      principalId: agent.id,
      kind: 'agent',
      displayName: 'a-claude',
      email: null,
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: fx.a,
      actsAs: fx.a,
      pathPrefix,
    });
  clientsKey = key('clients');
  wholeKey = key(null);
  notesKey = key('notes');

  const create = (nodeId: string, memoryIds: string[], privateTo: string | null = null) =>
    withLoop(fx.deps.db, fx.kenso, (tx, loopAgent) =>
      createLoopImprovement(tx, fx.deps, loopAgent, {
        nodeId,
        baseVersion: 1,
        title: 'Change the renewal month to April',
        why: 'The sessions say April',
        newBody: NEW_BODY,
        memoryIds,
        privateTo,
      }),
    );
  // The shared proposals here wait for a person, as ones made before S-tier task 71 did: the loop
  // now creates them deferred in a review folder too, so they are set back to pending by hand.
  const waiting = async (made: { improvementId: string }) => {
    await fx.admin.execute(sql`
      update improvements set status = 'pending', deferred_reason = null where id = ${made.improvementId}`);
    return made.improvementId;
  };
  const file = (name: string) => addFile(fx, `clients/acme/${name}.md`, BODY);
  const inNotes = (text: string) => addMemory(fx, text, { folderId: notesId });
  const inAcme = (text: string) => addMemory(fx, text);
  const own = (text: string) => addMemory(fx, text, { folderId: null, owner: fx.a });

  ids.fromNotes = await waiting(
    await create(await file('from-notes'), [
      await inNotes('The Acme renewal moved to April.'),
      await inNotes('Acme signs in April.'),
    ]),
  );
  ids.fromAcme = await waiting(
    await create(await file('from-acme'), [await inAcme('Acme renews in April now.')]),
  );
  ids.mixed = await waiting(
    await create(await file('mixed'), [
      await inAcme('Acme confirmed April.'),
      await inNotes('April is the new Acme renewal month.'),
    ]),
  );
  ids.shared = (
    await create(await file('shared'), [await own('My note: Acme renews in April.')], fx.a)
  ).improvementId;
  // Accepting a private proposal shares it; in a review folder it then waits as any other.
  const shared = await acceptImprovement(fx.ctx, fx.asA, { id: ids.shared });
  expect(shared.file).toBeNull();
  ids.mine = (
    await create(await file('mine'), [await own('My other note: Acme pays in April.')], fx.a)
  ).improvementId;
  // An agent's write that once became a proposal of its own. The file is in clients/acme.
  await file('by-agent');
  const proposed = await storeProposal(fx.ctx, wholeKey, {
    path: 'clients/acme/by-agent.md',
    body: NEW_BODY,
    baseVersion: 1,
  });
  ids.byAgent = proposed.improvement.id;
});
afterAll(() => fx?.close());

/** The refusal as the API would answer it: code, message and the rest. */
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    const { code, message, extra } = error as { code: string; message: string; extra: unknown };
    return { code, message, extra };
  }
  throw new Error('Expected a refusal');
};
const listed = async (caller: Caller, status?: 'pending' | 'accepted') =>
  (await listImprovements(fx.ctx, caller, status ? { status } : {})).data.map((item) => item.id);
const statusOf = async (id: string) =>
  (await fx.one<{ status: string }>(sql`select status from improvements where id = ${id}`)).status;

describe('a key limited to clients and a loop proposal drawn from notes/ (B9)', () => {
  it('reads it as a missing improvement, byte for byte', async () => {
    const missing = await refusal(() => getImprovement(fx.ctx, clientsKey, { id: randomUUID() }));
    expect(missing.code).toBe('not_found');
    for (const id of [ids.fromNotes, ids.mixed, ids.mine]) {
      expect(await refusal(() => getImprovement(fx.ctx, clientsKey, { id })), id).toEqual(missing);
    }
    // No improvement.read event for a refused read.
    const read = await fx.admin.execute(sql`
      select 1 from audit_events
      where action = 'improvement.read' and actor_principal_id = ${clientsKey.principalId}`);
    expect(read).toHaveLength(0);
  });

  it("still reads a proposal drawn from inside its prefix, one a person shared, and an agent's own", async () => {
    for (const id of [ids.fromAcme, ids.shared, ids.byAgent]) {
      const read = await getImprovement(fx.ctx, clientsKey, { id });
      expect(read.id, id).toBe(id);
      expect(read.newBody).toBe(NEW_BODY);
    }
  });

  it('does not list it, and the count of the list leaves it out', async () => {
    const seen = await listed(clientsKey);
    expect([...seen].sort()).toEqual([ids.fromAcme, ids.shared, ids.byAgent].sort());
    const [event] = await fx.admin.execute<{ detail: { count: number } }>(sql`
      select detail from audit_events
      where action = 'improvement.list' and actor_principal_id = ${clientsKey.principalId}
      order by seq desc limit 1`);
    expect(event?.detail.count).toBe(3);
  });

  it('is not what a key with no prefix, the person, or a key on another prefix meets', async () => {
    const all = Object.values(ids).sort();
    expect((await listed(wholeKey)).sort()).toEqual(all);
    expect((await listed(fx.asA)).sort()).toEqual(all);
    for (const id of all) {
      expect((await getImprovement(fx.ctx, wholeKey, { id })).id).toBe(id);
    }
    // A key limited to notes sees no proposal on a file in clients/, as before.
    expect(await listed(notesKey)).toEqual([]);
    expect(
      (await refusal(() => getImprovement(fx.ctx, notesKey, { id: ids.fromNotes }))).code,
    ).toBe('not_found');
  });

  it('gets the same answer for accept and dismiss as for an improvement that does not exist', async () => {
    // Deciding a review is a person's act: every agent key is refused before anything is looked
    // up, so the reply cannot tell a hidden proposal from a missing one.
    const unknown = randomUUID();
    const accept = (id: string) => refusal(() => acceptImprovement(fx.ctx, clientsKey, { id }));
    const dismiss = (id: string) => refusal(() => dismissImprovement(fx.ctx, clientsKey, { id }));
    expect(await accept(ids.fromNotes)).toEqual(await accept(unknown));
    expect(await dismiss(ids.fromNotes)).toEqual(await dismiss(unknown));
    expect(await statusOf(ids.fromNotes)).toBe('pending');
  });

  it('stays hidden once a person accepted it', async () => {
    const accepted = await acceptImprovement(fx.ctx, fx.asA, { id: ids.fromNotes });
    expect(accepted.improvement.status).toBe('accepted');
    expect(await listed(clientsKey, 'accepted')).toEqual([]);
    expect(
      (await refusal(() => getImprovement(fx.ctx, clientsKey, { id: ids.fromNotes }))).code,
    ).toBe('not_found');
    expect(await listed(wholeKey, 'accepted')).toEqual([ids.fromNotes]);
  });
});

describe("the loop's agent (B3)", () => {
  it('is not deleted by an admin: 403 with what to do instead, and nothing changes', async () => {
    const agentId = await fx.agentId();
    await expect(deleteAgent(fx.ctx, fx.asAdmin, { id: agentId })).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Switch the loop off instead',
    });
    const agent = await fx.one<{ deleted_at: string | null }>(
      sql`select deleted_at from principals where id = ${agentId}`,
    );
    expect(agent.deleted_at).toBeNull();
    expect(await fx.agentId()).toBe(agentId);
    const events = await fx.admin.execute(
      sql`select 1 from audit_events where action = 'agent.delete' and resource_id = ${agentId}`,
    );
    expect(events).toHaveLength(0);
  });

  it('stays the same agent through switching the loop off and on, and its proposals keep their guard', async () => {
    const agentId = await fx.agentId();
    const settings = await getLoopSettings(fx.ctx, fx.asAdmin);
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    // Off, the agent is still the loop's: it cannot be deleted then either.
    await expect(deleteAgent(fx.ctx, fx.asAdmin, { id: agentId })).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Switch the loop off instead',
    });
    await putLoopSettings(fx.ctx, fx.asAdmin, {
      enabled: true,
      monthlyCapCents: settings.monthlyCapCents ?? 500,
    });
    expect(await fx.agentId()).toBe(agentId);
    // b@test cannot read a@test's private memory: the loop's proposal that cites it stays hidden.
    await expect(getImprovement(fx.ctx, fx.asB, { id: ids.mine })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('leaves every other agent deletable', async () => {
    await deleteAgent(fx.ctx, fx.asA, { id: wholeKey.principalId });
    const agent = await fx.one<{ deleted_at: string | null }>(
      sql`select deleted_at from principals where id = ${wholeKey.principalId}`,
    );
    expect(agent.deleted_at).not.toBeNull();
  });
});
