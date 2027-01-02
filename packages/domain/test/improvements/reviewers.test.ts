// Web wiring, Stage 3, task 70: under a folder with reviewers only they, or a workspace admin,
// accept an improvement, and only they, an admin or the asker dismiss it. The reviewers that count
// are those of the nearest folder at or above the file that has any. What becomes an improvement
// does not change.
import { randomUUID } from 'node:crypto';
import { type Caller, improvements, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteReviewer, listReviewers, putReviewer } from '../../src/access/reviewers.ts';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { putGrant } from '../../src/grants/grants.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { effectiveWritePolicy } from '../../src/improvements/policy.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { testCaller } from '../helpers.ts';
import { type PrivateFixture, privateFixture } from '../loop/private-fixture.ts';
import { type Fixture, setup, storeProposal } from './fixture.ts';

type Failure = { code: string; message: string; extra: Record<string, unknown> };

let fx: Fixture;
let boss: Caller; // an admin person
let b: Caller; // an editor with no grants
let c: Caller; // an editor with no grants

const NOT_REVIEWER = { code: 'forbidden', extra: { reason: 'not_reviewer' } };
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
/** A file at version 1, written by `writer`, and one pending improvement on it. */
const ask = async (
  path: string,
  proposedBy: string,
  askedBy: string | null,
  writer: Caller = fx.asA,
) => {
  await putFile(fx.ctx, writer, { path, body: `# ${path}`, baseVersion: 0 });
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
const reviewersOn = async (caller: Caller, path: string) =>
  (await listImprovements(fx.ctx, caller, { path, status: 'all' })).data[0]?.reviewers;
const group = async (name: string, members: string[]) => {
  const [row] = await fx.admin.execute<{ id: string }>(
    sql`insert into groups (workspace_id, name) values (${fx.kenso}, ${name}) returning id`,
  );
  for (const principalId of members) {
    await fx.admin.execute(sql`
      insert into group_members (workspace_id, group_id, principal_id)
      values (${fx.kenso}, ${row?.id}, ${principalId})`);
  }
  return row?.id as string;
};

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id`);
    const personId = row?.id as string;
    await fx.admin.execute(sql`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${fx.kenso}, ${personId}, ${role})`);
    return personId;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  boss = testCaller({ ...base, principalId: await person('boss@test', 'admin'), role: 'admin' });
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });
  c = testCaller({ ...base, principalId: await person('c@test', 'editor'), role: 'editor' });
});
afterAll(() => fx?.close());

describe('accepting under a folder with reviewers', () => {
  it("refuses another editor with 403 not_reviewer, leaves it pending, and takes the reviewer's accept", async () => {
    const id = await ask('rev/one.md', fx.agentId, null);
    await putReviewer(fx.ctx, boss, { path: 'rev', principal: 'b@test' });
    const refused = await failure(acceptImprovement(fx.ctx, c, { id }));
    expect(refused).toMatchObject(NOT_REVIEWER);
    expect(refused.message).toBe("Only this folder's reviewers can accept this");
    expect(await statusOf(id)).toEqual({ status: 'pending', decided_by: null });
    expect(await versionsOf('rev/one.md')).toEqual([1]);
    const accepted = await acceptImprovement(fx.ctx, b, { id });
    expect(accepted.improvement).toMatchObject({
      status: 'accepted',
      reviewers: [{ id: b.principalId, displayName: 'b@test' }],
    });
    expect(await versionsOf('rev/one.md')).toEqual([1, 2]);
  });

  it("answers own_proposal for the reviewer's own request, and lets an admin who is not a reviewer accept it", async () => {
    const id = await ask('rev/two.md', b.principalId, b.principalId);
    expect(await failure(acceptImprovement(fx.ctx, b, { id }))).toMatchObject({
      code: 'forbidden',
      extra: { reason: 'own_proposal' },
    });
    expect((await acceptImprovement(fx.ctx, boss, { id })).improvement.status).toBe('accepted');
  });

  it('answers own_proposal, not not_reviewer, for an asker who is not a reviewer either', async () => {
    const id = await ask('rev/three.md', c.principalId, c.principalId);
    expect(await failure(acceptImprovement(fx.ctx, c, { id }))).toMatchObject({
      code: 'forbidden',
      extra: { reason: 'own_proposal' },
    });
    expect(await statusOf(id)).toEqual({ status: 'pending', decided_by: null });
  });

  it('applies the folder above to a subfolder without reviewers, and a subfolder with its own follows its own', async () => {
    const deep = await ask('rev/sub/deep.md', fx.agentId, null);
    expect(await failure(acceptImprovement(fx.ctx, c, { id: deep }))).toMatchObject(NOT_REVIEWER);
    expect(await reviewersOn(c, 'rev/sub/deep.md')).toEqual([
      { id: b.principalId, displayName: 'b@test' },
    ]);
    const near = await ask('rev/near/x.md', fx.agentId, null);
    await putReviewer(fx.ctx, boss, { path: 'rev/near', principal: 'c@test' });
    // One page, files under two folders with different reviewers: each row carries its own.
    const page = await listImprovements(fx.ctx, fx.asA, { folder: 'rev' });
    expect(
      Object.fromEntries(
        page.data.map((one) => [one.path, one.reviewers?.map((who) => who.displayName)]),
      ),
    ).toEqual({
      'rev/three.md': ['b@test'],
      'rev/sub/deep.md': ['b@test'],
      'rev/near/x.md': ['c@test'],
    });
    expect(await failure(acceptImprovement(fx.ctx, b, { id: near }))).toMatchObject(NOT_REVIEWER);
    expect((await acceptImprovement(fx.ctx, c, { id: near })).improvement.status).toBe('accepted');
    expect((await acceptImprovement(fx.ctx, b, { id: deep })).improvement.status).toBe('accepted');
  });

  it('returns the folder to "any writer" when its last reviewer is removed', async () => {
    const id = await ask('solo/x.md', fx.agentId, null);
    const entry = await putReviewer(fx.ctx, boss, { path: 'solo', principal: 'b@test' });
    expect(await failure(acceptImprovement(fx.ctx, c, { id }))).toMatchObject(NOT_REVIEWER);
    await deleteReviewer(fx.ctx, boss, { id: entry.id });
    expect(await reviewersOn(c, 'solo/x.md')).toEqual([]);
    expect((await acceptImprovement(fx.ctx, c, { id })).improvement.status).toBe('accepted');
  });

  it('takes every member of a reviewing group, and nobody else', async () => {
    await group('leads', [b.principalId]);
    const id = await ask('grp/x.md', fx.agentId, null);
    await putReviewer(fx.ctx, boss, { path: 'grp', group: 'leads' });
    expect(await reviewersOn(c, 'grp/x.md')).toEqual([
      { id: b.principalId, displayName: 'b@test' },
    ]);
    expect(await failure(acceptImprovement(fx.ctx, c, { id }))).toMatchObject(NOT_REVIEWER);
    expect((await acceptImprovement(fx.ctx, b, { id })).improvement.status).toBe('accepted');
  });

  it('names a person once who is a reviewer himself and through a group, people by name', async () => {
    await group('both', [b.principalId, c.principalId]);
    const id = await ask('twice/x.md', fx.agentId, null);
    await putReviewer(fx.ctx, boss, { path: 'twice', principal: 'c@test' });
    await putReviewer(fx.ctx, boss, { path: 'twice', group: 'both' });
    expect(await reviewersOn(fx.asA, 'twice/x.md')).toEqual([
      { id: b.principalId, displayName: 'b@test' },
      { id: c.principalId, displayName: 'c@test' },
    ]);
    expect(await failure(acceptImprovement(fx.ctx, fx.asA, { id }))).toMatchObject(NOT_REVIEWER);
    expect((await acceptImprovement(fx.ctx, c, { id })).improvement.status).toBe('accepted');
  });

  it('a group everyone left still counts: nobody is named, and only an admin accepts', async () => {
    const id = await ask('left/x.md', fx.agentId, null);
    const groupId = await group('leavers', [b.principalId]);
    await putReviewer(fx.ctx, boss, { path: 'left', group: 'leavers' });
    await fx.admin.execute(sql`delete from group_members where group_id = ${groupId}`);
    expect(await reviewersOn(c, 'left/x.md')).toEqual([]);
    expect((await listReviewers(fx.ctx, c, { path: 'left' })).data).toMatchObject([
      { group: { id: groupId }, canWrite: false },
    ]);
    for (const caller of [b, c]) {
      expect(await failure(acceptImprovement(fx.ctx, caller, { id }))).toMatchObject(NOT_REVIEWER);
    }
    expect((await acceptImprovement(fx.ctx, boss, { id })).improvement.status).toBe('accepted');
  });

  it('an entry whose group is deleted names nobody: the folder is back to any writer', async () => {
    const id = await ask('gone/x.md', fx.agentId, null);
    const groupId = await group('temps', [b.principalId]);
    await putReviewer(fx.ctx, boss, { path: 'gone', group: 'temps' });
    expect(await failure(acceptImprovement(fx.ctx, c, { id }))).toMatchObject(NOT_REVIEWER);
    // folder_reviewers.group_id has no foreign key: the entry outlives its group.
    await fx.admin.execute(sql`delete from group_members where group_id = ${groupId}`);
    await fx.admin.execute(sql`delete from groups where id = ${groupId}`);
    const [left] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from folder_reviewers where group_id = ${groupId}`,
    );
    expect(left?.n).toBe(1);
    expect(await reviewersOn(c, 'gone/x.md')).toEqual([]);
    expect((await acceptImprovement(fx.ctx, c, { id })).improvement.status).toBe('accepted');
  });

  it('a reviewer who lost edit cannot accept: accepting still needs write', async () => {
    await createFolder(fx.ctx, boss, { path: 'locked', access: 'restricted' });
    await putGrant(fx.ctx, boss, { path: 'locked', principal: 'b@test', role: 'edit' });
    await putReviewer(fx.ctx, boss, { path: 'locked', principal: 'b@test' });
    const id = await ask('locked/y.md', fx.agentId, null, boss); // a@test cannot write there
    await putGrant(fx.ctx, boss, { path: 'locked', principal: 'b@test', role: 'view' });
    const refused = await failure(acceptImprovement(fx.ctx, b, { id }));
    expect(refused).toMatchObject({
      code: 'forbidden',
      message: 'You can read this but not change it',
    });
    expect(refused.extra.reason).toBeUndefined();
    expect((await listReviewers(fx.ctx, boss, { path: 'locked' })).data).toMatchObject([
      { canWrite: false },
    ]);
    // Someone who cannot see the file gets what a missing improvement gets, reviewers or not.
    expect(await failure(acceptImprovement(fx.ctx, c, { id }))).toMatchObject({
      code: 'not_found',
      message: 'No such improvement',
    });
    expect((await acceptImprovement(fx.ctx, boss, { id })).improvement.status).toBe('accepted');
  });
});

describe('dismissing under a folder with reviewers', () => {
  it('lets a reviewer, an admin and the asker dismiss, and refuses any other writer', async () => {
    const make = (name: string, askedBy: string | null) =>
      ask(`dis/${name}.md`, askedBy ?? fx.agentId, askedBy);
    // The folder must exist before it gets a reviewer: the first file makes it.
    const byReviewer = await make('one', null);
    await putReviewer(fx.ctx, boss, { path: 'dis', principal: 'b@test' });
    const byAdmin = await make('two', null);
    const byAsker = await make('three', c.principalId);
    const byOther = await make('four', null);
    const refused = await failure(dismissImprovement(fx.ctx, c, { id: byOther }));
    expect(refused).toMatchObject(NOT_REVIEWER);
    expect(refused.message).toBe("Only this folder's reviewers can dismiss this");
    expect(await statusOf(byOther)).toEqual({ status: 'pending', decided_by: null });
    expect((await dismissImprovement(fx.ctx, b, { id: byReviewer })).status).toBe('dismissed');
    expect((await dismissImprovement(fx.ctx, boss, { id: byAdmin })).status).toBe('dismissed');
    const withdrawn = await dismissImprovement(fx.ctx, c, { id: byAsker }); // c asked, c withdraws
    expect(withdrawn).toMatchObject({ status: 'dismissed', reviewers: [{ id: b.principalId }] });
  });

  it('with no reviewers any writer dismisses, and the reply carries an empty list', async () => {
    const id = await ask('free-dis/x.md', fx.agentId, null);
    expect(await dismissImprovement(fx.ctx, c, { id })).toMatchObject({
      status: 'dismissed',
      reviewers: [],
    });
  });
});

// Stage 3 review A, I2: an empty list alone cannot tell "any writer" from "only an admin", so every
// reply says whose reviewers apply: reviewersFrom, null when no folder at or above has any.
describe('the reply says whose reviewers apply', () => {
  const ONLY_ADMIN = { reviewers: [], reviewersFrom: 'ops' };

  it('a folder whose only reviewer is a group nobody is in: list, detail, accept and dismiss name it, and an editor is refused', async () => {
    const id = await ask('ops/x.md', fx.agentId, null);
    const other = await ask('ops/y.md', fx.agentId, null);
    const groupId = await group('ops-leads', [b.principalId]);
    await putReviewer(fx.ctx, boss, { path: 'ops', group: 'ops-leads' });
    await fx.admin.execute(sql`delete from group_members where group_id = ${groupId}`);
    expect((await listImprovements(fx.ctx, c, { path: 'ops/x.md' })).data[0]).toMatchObject(
      ONLY_ADMIN,
    );
    expect(await getImprovement(fx.ctx, c, { id })).toMatchObject(ONLY_ADMIN);
    expect(await failure(acceptImprovement(fx.ctx, c, { id }))).toMatchObject(NOT_REVIEWER);
    expect((await acceptImprovement(fx.ctx, boss, { id })).improvement).toMatchObject({
      status: 'accepted',
      ...ONLY_ADMIN,
    });
    expect(await dismissImprovement(fx.ctx, boss, { id: other })).toMatchObject({
      status: 'dismissed',
      ...ONLY_ADMIN,
    });
  });

  it('names the nearest folder that has reviewers, and null where none has', async () => {
    const deep = await ask('ops2/sub/x.md', fx.agentId, null);
    await putReviewer(fx.ctx, boss, { path: 'ops2', principal: 'b@test' });
    expect(await getImprovement(fx.ctx, c, { id: deep })).toMatchObject({
      reviewers: [{ id: b.principalId }],
      reviewersFrom: 'ops2',
    });
    const free = await ask('free2/x.md', fx.agentId, null);
    const none = { reviewers: [], reviewersFrom: null };
    expect((await listImprovements(fx.ctx, c, { path: 'free2/x.md' })).data[0]).toMatchObject(none);
    expect(await getImprovement(fx.ctx, c, { id: free })).toMatchObject(none);
    expect((await acceptImprovement(fx.ctx, c, { id: free })).improvement).toMatchObject(none);
  });
});

describe('a proposal private to its owner, under a folder whose reviewer group is empty', () => {
  let pf: PrivateFixture;
  let node = '';

  beforeAll(async () => {
    pf = await privateFixture();
    await putFile(pf.ctx, pf.asA, { path: 'ops/x.md', body: '# Ops', baseVersion: 0 });
    // "ops is a review folder" (the test below): say so.
    await pf.admin.execute(
      sql`update nodes set write_policy = 'review' where workspace_id = ${pf.kenso} and path = 'ops'`,
    );
    node = (
      await pf.one<{ id: string }>(
        sql`select id from nodes where path = 'ops/x.md' and deleted_at is null`,
      )
    ).id;
    const { id: groupId } = await pf.one<{ id: string }>(
      sql`insert into groups (workspace_id, name) values (${pf.kenso}, 'ops-leads') returning id`,
    );
    await pf.admin.execute(sql`
      insert into group_members (workspace_id, group_id, principal_id)
      values (${pf.kenso}, ${groupId}, ${pf.b})`);
    await putReviewer(pf.ctx, pf.asAdmin, { path: 'ops', group: 'ops-leads' });
    await pf.admin.execute(sql`delete from group_members where group_id = ${groupId}`);
  });
  afterAll(() => pf?.close());

  it('accepting shares it and says only an admin decides it now; dismissing says the same', async () => {
    // ops is a review folder: the hook shares the proposal and returns it pending (accept.ts).
    const shared = await pf.propose(node, [], { privateTo: pf.a });
    const result = await acceptImprovement(pf.ctx, pf.asA, { id: shared });
    expect(result.file).toBeNull();
    expect(result.improvement).toMatchObject({
      status: 'pending',
      reviewers: [],
      reviewersFrom: 'ops',
    });
    const kept = await pf.propose(node, [], { privateTo: pf.a });
    expect(await dismissImprovement(pf.ctx, pf.asA, { id: kept })).toMatchObject({
      status: 'dismissed',
      reviewers: [],
      reviewersFrom: 'ops',
    });
  });
});

describe('what reviewers do not change', () => {
  it("a direct folder with reviewers still takes a writer's direct write, and its policy reads as before", async () => {
    await putFile(fx.ctx, fx.asA, { path: 'direct-rev/x.md', body: 'v1', baseVersion: 0 });
    await fx.setPolicy('direct-rev', 'direct');
    await putReviewer(fx.ctx, boss, { path: 'direct-rev', principal: 'b@test' });
    const nodeId = await fx.nodeId('direct-rev/x.md');
    const policy = await withPrincipal(fx.ctx.db, c, (tx) => effectiveWritePolicy(tx, nodeId));
    expect(policy).toBe('direct');
    const written = await putFile(fx.ctx, c, {
      path: 'direct-rev/x.md',
      body: 'v2',
      baseVersion: 1,
    });
    expect(written).toMatchObject({ version: 2 }); // not an improvement: c is not asked to wait
    const byAgent = await putFile(fx.ctx, fx.asAgent, {
      path: 'direct-rev/x.md',
      body: 'v3',
      baseVersion: 2,
    });
    expect(byAgent).toMatchObject({ version: 3 });
  });

  it("a review folder with reviewers refuses an agent's write as one without does, names no reviewer, and a stored proposal names them", async () => {
    await putFile(fx.ctx, fx.asA, { path: 'review-rev/x.md', body: 'v1', baseVersion: 0 });
    await fx.setPolicy('review-rev', 'review');
    await putReviewer(fx.ctx, boss, { path: 'review-rev', principal: 'b@test' });
    const nodeId = await fx.nodeId('review-rev/x.md');
    expect(await withPrincipal(fx.ctx.db, c, (tx) => effectiveWritePolicy(tx, nodeId))).toBe(
      'review',
    );
    const input = { path: 'review-rev/x.md', body: 'v2', baseVersion: 1 };
    // The whole refusal: nobody is named in it, and nothing says the folder has reviewers.
    await expect(putFile(fx.ctx, fx.asAgent, input)).rejects.toMatchObject({
      code: 'forbidden',
      message: 'This folder takes changes from people only. Save it as a memory instead.',
      extra: {},
    });
    const byAgent = await storeProposal(fx.ctx, fx.asAgent, input);
    const decides = { reviewers: [{ id: b.principalId }], reviewersFrom: 'review-rev' };
    expect(byAgent).toMatchObject({ improvement: { status: 'pending', ...decides } });
    // The same agent sending the same body again gets the same proposal back, named the same way.
    const again = await storeProposal(fx.ctx, fx.asAgent, input);
    expect(again).toMatchObject({ improvement: { status: 'pending', ...decides } });
    // A person who is not a reviewer still writes the file directly.
    const byPerson = await putFile(fx.ctx, c, {
      path: 'review-rev/x.md',
      body: 'v2',
      baseVersion: 1,
    });
    expect(byPerson).toMatchObject({ version: 2 });
  });

  it('a folder with no reviewers anywhere above works as before, and its improvements carry an empty list', async () => {
    const id = await ask('free/x.md', fx.agentId, null);
    expect(await reviewersOn(c, 'free/x.md')).toEqual([]);
    expect((await acceptImprovement(fx.ctx, c, { id })).improvement).toMatchObject({
      status: 'accepted',
      reviewers: [],
    });
  });
});

describe('a proposal private to its owner, in a direct folder with reviewers', () => {
  let pf: PrivateFixture;
  const audit = (action: string, id: string) =>
    pf.sql`select actor_principal_id from audit_events where action = ${action} and resource_id = ${id} order by seq`;
  const version = async () =>
    Number(
      (
        await pf.one<{ v: number }>(
          sql`select current_version as v from nodes where id = ${pf.other}`,
        )
      ).v,
    );

  beforeAll(async () => {
    pf = await privateFixture();
    await pf.admin.execute(
      sql`update nodes set write_policy = 'direct' where path = 'clients/acme'`,
    );
    await putReviewer(pf.ctx, pf.asAdmin, { path: 'clients/acme', principal: 'b@test' });
  });
  afterAll(() => pf?.close());

  it('is shared, not applied, when its owner is not a reviewer; then a reviewer applies it', async () => {
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const before = await version();
    const result = await acceptImprovement(pf.ctx, pf.asA, { id });
    expect(result.file).toBeNull();
    expect(result.improvement).toMatchObject({
      id,
      status: 'pending',
      decidedBy: null,
      reviewers: [{ id: pf.b, displayName: 'b@test' }],
    });
    expect(await pf.row(id)).toMatchObject({
      status: 'pending',
      private_to: null,
      shared_by: pf.a,
    });
    expect(await version()).toBe(before);
    expect(await audit('improvement.share', id)).toHaveLength(1);
    expect(await audit('improvement.accept', id)).toHaveLength(0);
    // Shared, it is an ordinary proposal: its owner, not a reviewer, is refused like anyone else.
    expect(await failure(acceptImprovement(pf.ctx, pf.asA, { id }))).toMatchObject(NOT_REVIEWER);
    const applied = await acceptImprovement(pf.ctx, pf.asB, { id });
    expect(applied.file).toMatchObject({ version: before + 1 });
    expect(applied.improvement).toMatchObject({ status: 'accepted', decidedBy: { id: pf.b } });
    expect(await version()).toBe(before + 1);
    expect(await audit('improvement.accept', id)).toHaveLength(1);
  });

  it('says private to its owner in the list and the detail, and no longer once accepting shared it', async () => {
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const listed = (await listImprovements(pf.ctx, pf.asA, {})).data.find((i) => i.id === id);
    expect(listed).toMatchObject({ private: true, reviewers: [{ id: pf.b }] });
    expect(await getImprovement(pf.ctx, pf.asA, { id })).toMatchObject({ private: true });
    const shared = await acceptImprovement(pf.ctx, pf.asA, { id });
    expect(shared.file).toBeNull();
    expect(shared.improvement).toMatchObject({ status: 'pending', private: false });
    expect(await getImprovement(pf.ctx, pf.asB, { id })).toMatchObject({ private: false });
  });

  it('its owner still dismisses it for themselves, and it stays private', async () => {
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const dismissed = await dismissImprovement(pf.ctx, pf.asA, { id });
    expect(dismissed.status).toBe('dismissed');
    expect(await pf.row(id)).toMatchObject({ status: 'dismissed', private_to: pf.a });
    expect(await audit('improvement.dismiss', id)).toHaveLength(1);
  });

  it('an admin who owns one shares and applies it in one call, reviewer or not', async () => {
    const [admin] = await pf.sql<{ id: string }[]>`
      select principal_id as id from workspace_members where workspace_id = ${pf.kenso} and role = 'admin' limit 1`;
    expect(admin?.id).toBe(pf.asAdmin.principalId);
    const id = await pf.propose(pf.other, [], { privateTo: pf.asAdmin.principalId });
    const before = await version();
    const result = await acceptImprovement(pf.ctx, pf.asAdmin, { id });
    expect(result.file).toMatchObject({ version: before + 1 });
    expect(result.improvement.status).toBe('accepted');
  });

  it('is shared and applied in one call when its owner is a reviewer too', async () => {
    await putReviewer(pf.ctx, pf.asAdmin, { path: 'clients/acme', principal: 'a@test' });
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const before = await version();
    const result = await acceptImprovement(pf.ctx, pf.asA, { id });
    expect(result.file).toMatchObject({ version: before + 1 });
    expect(result.improvement).toMatchObject({ status: 'accepted', decidedBy: { id: pf.a } });
    expect(await pf.row(id)).toMatchObject({
      status: 'accepted',
      private_to: null,
      shared_by: pf.a,
    });
    expect(await audit('improvement.share', id)).toHaveLength(1);
    expect(await audit('improvement.accept', id)).toHaveLength(1);
  });
});
