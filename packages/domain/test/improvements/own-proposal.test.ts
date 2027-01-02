// Web wiring, task 10: a person who asked someone else to review a change (improvements.asked_by)
// may not accept it themselves, an admin included. They may still dismiss it. A person's own write
// through an MCP client into a review folder is not an ask: they may accept it. Every improvement
// names who asked (askedBy).
import { randomUUID } from 'node:crypto';
import { type Caller, improvements } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup, storeProposal } from './fixture.ts';

type Failure = { code: string; message: string; extra: Record<string, unknown> };

let fx: Fixture;
let boss: Caller; // an admin person
let b: Caller; // an editor with no grants
let goneId = ''; // a person who is not a member of the workspace

const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
const statusOf = async (improvementId: string) => {
  const [row] = await fx.admin.execute<{ status: string; decided_by: string | null }>(
    sql`select status, decided_by from improvements where id = ${improvementId}`,
  );
  return row;
};
const versionsOf = async (path: string) =>
  (
    await fx.admin.execute<{ version: number }>(sql`
      select fv.version from file_versions fv join nodes n on n.id = fv.node_id
      where n.path = ${path} and n.deleted_at is null order by fv.version`)
  ).map((row) => row.version);
/** A file at version 1 and one pending improvement on it, proposed by `proposedBy`. */
const ask = async (path: string, proposedBy: string, askedBy: string | null) => {
  await putFile(fx.ctx, fx.asA, { path, body: `# ${path}`, baseVersion: 0 });
  const nodeId = await fx.nodeId(path);
  const newId = randomUUID();
  await fx.admin.transaction(async (tx) => {
    const enc = (column: string, text: string) =>
      encryptField(tx, fx.ctx, fx.kenso, column, newId, text);
    await tx.insert(improvements).values({
      id: newId,
      workspaceId: fx.kenso,
      nodeId,
      baseVersion: 1,
      titleEnc: await enc('improvements.title_enc', `Change ${path}`),
      whyEnc: await enc('improvements.why_enc', 'Please review'),
      newBodyEnc: await enc('improvements.new_body_enc', 'A reviewed body'),
      status: 'pending',
      proposedBy,
      askedBy,
    });
  });
  return newId;
};

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string | null) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id`);
    const personId = row?.id as string;
    if (role) {
      await fx.admin.execute(sql`
        insert into workspace_members (workspace_id, principal_id, role)
        values (${fx.kenso}, ${personId}, ${role})`);
    }
    return personId;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  boss = testCaller({ ...base, principalId: await person('boss@test', 'admin'), role: 'admin' });
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });
  goneId = await person('gone@test', null);
});
afterAll(() => fx?.close());

describe('own proposal', () => {
  it("refuses the asker's accept and leaves the improvement pending", async () => {
    const asked = await ask('asks/one.md', fx.a, fx.a);
    const refused = await failure(acceptImprovement(fx.ctx, fx.asA, { id: asked }));
    expect(refused).toMatchObject({ code: 'forbidden', extra: { reason: 'own_proposal' } });
    expect(await statusOf(asked)).toEqual({ status: 'pending', decided_by: null });
    expect(await versionsOf('asks/one.md')).toEqual([1]);
    // Someone else accepts it.
    const accepted = await acceptImprovement(fx.ctx, b, { id: asked });
    expect(accepted.improvement.status).toBe('accepted');
    expect(await statusOf(asked)).toEqual({ status: 'accepted', decided_by: b.principalId });
    expect(await versionsOf('asks/one.md')).toEqual([1, 2]);
  });

  it('refuses an admin who asked too, with any body', async () => {
    const asked = await ask('asks/two.md', boss.principalId, boss.principalId);
    for (const input of [{ id: asked }, { id: asked, body: 'An edited body' }]) {
      expect(await failure(acceptImprovement(fx.ctx, boss, input))).toMatchObject({
        code: 'forbidden',
        extra: { reason: 'own_proposal' },
      });
    }
    expect((await acceptImprovement(fx.ctx, fx.asA, { id: asked })).improvement.status).toBe(
      'accepted',
    );
  });

  it('lets the asker dismiss what they asked for', async () => {
    const asked = await ask('asks/three.md', fx.a, fx.a);
    expect((await dismissImprovement(fx.ctx, fx.asA, { id: asked })).status).toBe('dismissed');
  });

  it('lets a person accept their own write through an MCP client', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'mcp/own.md', body: 'v1', baseVersion: 0 });
    await fx.setPolicy('mcp', 'review');
    const viaMcp: Caller = { ...fx.asA, via: 'mcp' };
    const { improvement: proposed } = await storeProposal(fx.ctx, viaMcp, {
      path: 'mcp/own.md',
      body: 'from claude.ai',
      baseVersion: 1,
    });
    expect(proposed.proposedBy.id).toBe(fx.a);
    expect(proposed.askedBy).toBeNull();
    const accepted = await acceptImprovement(fx.ctx, fx.asA, { id: proposed.id });
    expect(accepted.improvement.status).toBe('accepted');
  });
});

describe('askedBy', () => {
  it('names who asked on list and get, null when nobody asked', async () => {
    const asked = await ask('named/asked.md', fx.a, fx.a);
    const plain = await ask('named/plain.md', fx.agentId, null);
    const gone = await ask('named/gone.md', fx.a, goneId);
    const listed = await listImprovements(fx.ctx, fx.asA, { folder: 'named' });
    const byId = Object.fromEntries(listed.data.map((item) => [item.id, item.askedBy]));
    expect(byId).toEqual({
      [asked]: { id: fx.a, displayName: 'a@test' },
      [plain]: null,
      // A principal the caller cannot read, as proposedBy and decidedBy name one.
      [gone]: { id: goneId, displayName: 'unknown' },
    });
    expect((await getImprovement(fx.ctx, fx.asA, { id: asked })).askedBy).toEqual({
      id: fx.a,
      displayName: 'a@test',
    });
    expect((await getImprovement(fx.ctx, fx.asA, { id: plain })).askedBy).toBeNull();
  });
});
