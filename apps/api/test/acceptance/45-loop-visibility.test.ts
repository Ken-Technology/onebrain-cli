// Loop acceptance step 22 (docs/prompts/loop/spec.md) seen from b@test, the reader a grant lets in
// on the file alone: who may read a loop proposal (task 26, packages/db/sql/82-evidence-visibility.sql).
// In process on a dev machine, against the built image in CI. The loop makes none any more
// (DEV-32643), so the case starts from a stored one, deferred as the loop left it: nobody may
// accept it. Set to pending, as an older one stands, $A's accept answers 409 evidence_restricted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const STATUSES = ['pending', 'deferred', 'accepted', 'dismissed', 'superseded'];
const q = (path: string) => encodeURIComponent(path);

describe('loop: who may read a loop proposal (step 22, seen from b@test)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let proposalId = '';
  const cited: string[] = [];

  const as = (token: string) => rest(stack, token);
  /** Every improvement id the token's owner can list, in any status. */
  const listedFor = async (token: string): Promise<string[]> => {
    const ids: string[] = [];
    for (const status of STATUSES) {
      const listed = await as(token).get(`improvements?status=${status}`);
      expect(listed.status).toBe(200);
      ids.push(...(listed.body.data as Json[]).map((item) => item.id as string));
    }
    return ids;
  };
  /** The improvements that wait for the token's owner to review. */
  const reviewList = async (token: string): Promise<string[]> => {
    const listed = await as(token).get('improvements?status=pending');
    expect(listed.status).toBe(200);
    return (listed.body.data as Json[]).map((item) => item.id as string);
  };
  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
    for (const note of [1, 2, 3]) {
      const text = `Acme moved its renewal to April (note ${note})`;
      const saved = await as(a).post('memories', { text, folder: 'clients/acme' });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      cited.push(saved.body.id as string);
    }
    proposalId = await stack.loopChange({
      path: OVERVIEW,
      find: 'Renewal is in March.',
      with: 'Renewal is in April.',
      memoryIds: cited,
    });
  });
  afterAll(() => stack?.stop());

  it('22. before the grant change: b cannot read the file, and the proposal is not in their list', async () => {
    const seen = await as(a).get(`improvements/${proposalId}`);
    expect(seen.body).toMatchObject({
      status: 'deferred',
      proposedBy: { displayName: 'one-brain' },
    });
    expect((seen.body.citations as Json[]).map((c) => c.ref).sort()).toEqual([...cited].sort());
    expect((await as(b).get(`files?path=${q(OVERVIEW)}`)).status).toBe(404);
    expect(await listedFor(b)).not.toContain(proposalId);
    expect((await as(b).get(`improvements/${proposalId}`)).status).toBe(404);
  });

  it("22. after a view grant on the file alone: still not in b's list and 404 by id; $A still sees it, and accepting it as a pending proposal answers 409", async () => {
    const grant = await as(admin).put('grants', {
      path: OVERVIEW,
      principal: 'b@test',
      role: 'view',
    });
    expect(grant.status).toBe(200);
    expect((await as(b).get(`files?path=${q(OVERVIEW)}`)).status).toBe(200); // b reads the file now
    expect(await listedFor(b)).not.toContain(proposalId);
    expect(await reviewList(b)).not.toContain(proposalId);
    expect((await as(b).get(`improvements/${proposalId}`)).status).toBe(404);
    expect((await as(b).post(`improvements/${proposalId}/accept`, {})).status).toBe(404);
    expect((await as(b).post(`improvements/${proposalId}/dismiss`, {})).status).toBe(404);

    expect((await as(a).get(`improvements/${proposalId}`)).status).toBe(200);
    expect(await listedFor(a)).toContain(proposalId);
    // A deferred change is no person's to settle, $A's included (S-tier D1).
    const refused = await as(a).post(`improvements/${proposalId}/accept`, {});
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({
      code: 'invalid_request',
      message: 'The improvement is deferred',
    });
    expect((await as(a).get(`improvements/${proposalId}`)).body.status).toBe('deferred');

    // Pending, as a proposal from before S-tier D1 stands: $A reads every memory it cites, so task
    // 19's check answers, not the policy.
    await stack.adminSql`
      update improvements set status = 'pending', deferred_reason = null where id = ${proposalId}`;
    const restricted = await as(a).post(`improvements/${proposalId}/accept`, {});
    expect(restricted.status).toBe(409);
    expect(restricted.body.error).toEqual({
      code: 'evidence_restricted',
      message: 'A source of this proposal is no longer visible to everyone who can read the file',
    });
    expect((await as(a).get(`improvements/${proposalId}`)).body.status).toBe('pending');
  });

  it('22. the next tick settles nothing: still pending, still hidden from b, still visible to $A', async () => {
    await stack.tick();
    expect((await as(a).get(`improvements/${proposalId}`)).body.status).toBe('pending');
    expect(await listedFor(a)).toContain(proposalId);
    expect(await listedFor(b)).not.toContain(proposalId);
    expect((await as(b).get(`improvements/${proposalId}`)).status).toBe(404);
  });
});
