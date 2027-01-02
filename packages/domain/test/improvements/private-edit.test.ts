// Tail wave, task 125: an owner's edit to a private proposal is refused, not dropped, when
// accepting would only share the proposal; where the owner applies it, the edit is written.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putReviewer } from '../../src/access/reviewers.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { type PrivateFixture, privateFixture } from '../loop/private-fixture.ts';

const SHARE_AS_PROPOSED =
  "This change goes to the folder's reviewers as the loop proposed it. Accept it without your edit to share it.";
const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected the call to fail');
};

describe('an edited accept of a private proposal, in a direct folder with reviewers', () => {
  let pf: PrivateFixture;
  const audits = (action: string, id: string) =>
    pf.sql`select 1 from audit_events where action = ${action} and resource_id = ${id}`;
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

  it('is refused when its owner is not a reviewer, and nothing is shared', async () => {
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const before = await version();
    const refused = await failure(acceptImprovement(pf.ctx, pf.asA, { id, body: '# Mine' }));
    expect(refused).toMatchObject({ code: 'invalid_request', message: SHARE_AS_PROPOSED });
    expect(await pf.row(id)).toMatchObject({
      status: 'pending',
      private_to: pf.a,
      shared_by: null,
    });
    expect(await audits('improvement.share', id)).toHaveLength(0);
    expect(await version()).toBe(before);
    // Without the edit it is shared as before.
    const shared = await acceptImprovement(pf.ctx, pf.asA, { id });
    expect(shared.file).toBeNull();
    expect(await pf.row(id)).toMatchObject({
      status: 'pending',
      private_to: null,
      shared_by: pf.a,
    });
  });

  it('shares it when its owner, not a reviewer, sends the drafted text unchanged', async () => {
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const before = await version();
    const shared = await acceptImprovement(pf.ctx, pf.asA, {
      id,
      body: '# Acme\nRenewal is in April.',
    });
    expect(shared.file).toBeNull();
    expect(await pf.row(id)).toMatchObject({
      status: 'pending',
      private_to: null,
      shared_by: pf.a,
    });
    expect(await version()).toBe(before);
  });

  it('writes the edit when its owner is a reviewer too', async () => {
    await putReviewer(pf.ctx, pf.asAdmin, { path: 'clients/acme', principal: 'a@test' });
    const id = await pf.propose(pf.other, [], { privateTo: pf.a });
    const applied = await acceptImprovement(pf.ctx, pf.asA, { id, body: '# Mine' });
    expect(applied.file).toMatchObject({ body: '# Mine' });
    expect(applied.improvement).toMatchObject({ status: 'accepted' });
  });
});

describe('an edited accept of a private proposal, in a review folder', () => {
  let pf: PrivateFixture;
  let node = '';
  const audits = (action: string, id: string) =>
    pf.sql`select 1 from audit_events where action = ${action} and resource_id = ${id}`;

  beforeAll(async () => {
    pf = await privateFixture();
    await putFile(pf.ctx, pf.asA, { path: 'ops/x.md', body: '# Ops', baseVersion: 0 });
    // ops is a review folder: accepting a private proposal there shares it, it does not apply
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
  });
  afterAll(() => pf?.close());

  it('is refused, and the proposal stays private to its owner', async () => {
    const id = await pf.propose(node, [], { privateTo: pf.a });
    const refused = await failure(acceptImprovement(pf.ctx, pf.asA, { id, body: '# Mine' }));
    expect(refused).toMatchObject({ code: 'invalid_request', message: SHARE_AS_PROPOSED });
    expect(await pf.row(id)).toMatchObject({
      status: 'pending',
      private_to: pf.a,
      shared_by: null,
    });
    expect(await audits('improvement.share', id)).toHaveLength(0);
    // Without the edit it is shared, pending for the folder's reviewers.
    const shared = await acceptImprovement(pf.ctx, pf.asA, { id });
    expect(shared.file).toBeNull();
    expect(shared.improvement).toMatchObject({ status: 'pending', reviewersFrom: 'ops' });
  });
});
