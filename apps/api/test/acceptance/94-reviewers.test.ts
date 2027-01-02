// Web wiring, Stage 3, task 70: GET, PUT and DELETE reviewers over REST, who accepts an
// improvement under a folder with reviewers, and what a caller without access gets: the reply of
// a folder, or an entry, that does not exist.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const q = encodeURIComponent;
const NOBODY = '00000000-0000-4000-8000-000000000000';
const PTO = 'handbook/pto.md';

describe('Folder reviewers over REST (web 70)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let c = '';
  let entry = ''; // b@test's entry on handbook

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const added = await runCli(stack, ['admin', 'members', 'add', 'c@test', '--role', 'editor'], {
      token: admin,
    });
    if (added.code !== 0) throw new Error(added.stderr);
    c = await stack.token('c@test');
    const put = await rest(stack, a).put('files', {
      path: PTO,
      body: 'Twenty days',
      baseVersion: 0,
    });
    if (put.status !== 200) throw new Error(`${PTO}: ${put.status} ${JSON.stringify(put.body)}`);
  });
  afterAll(() => stack?.stop());

  const shown = (reply: Reply, what: string) => JSON.stringify(reply.body).replaceAll(what, '<it>');
  /** A stored ask of a@test for a review of a change to handbook/pto.md; answers its id. */
  const propose = async (body: string) => {
    const at = await rest(stack, a).get(`files?path=${q(PTO)}`);
    const stored = await stack.propose(a, {
      path: PTO,
      body,
      baseVersion: at.body.version,
      propose: true,
    });
    return stored.id;
  };

  it('PUT reviewers lets a manager name a reviewer, and GET reviewers shows it to every reader, on the folder and on a file below', async () => {
    const put = await rest(stack, admin).put('reviewers', {
      path: 'handbook',
      principal: 'b@test',
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toEqual({
      id: expect.any(String),
      principal: { id: expect.any(String), displayName: expect.any(String) },
      group: null,
      canWrite: true,
      addedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    entry = put.body.id;
    const again = await rest(stack, admin).put('reviewers', {
      path: 'handbook',
      principal: 'b@test',
    });
    expect(again.body.id).toBe(entry);
    const onFolder = await rest(stack, c).get(`reviewers?path=${q('handbook')}`);
    expect(onFolder.status).toBe(200);
    expect(onFolder.body).toEqual({ data: [put.body], inheritedFrom: null });
    const onFile = await rest(stack, c).get(`reviewers?path=${q(PTO)}`);
    expect(onFile.body).toEqual({ data: [put.body], inheritedFrom: 'handbook' });
    // A folder with none, and none above it, says so.
    expect((await rest(stack, c).get(`reviewers?path=${q('clients')}`)).body).toEqual({
      data: [],
      inheritedFrom: null,
    });
  });

  it('only the reviewer or an admin accepts: another editor gets 403 not_reviewer, the asker own_proposal', async () => {
    const id = await propose('Twenty-five days');
    const listed = await rest(stack, c).get(`improvements?path=${q(PTO)}`);
    expect(listed.body.data[0].reviewers).toEqual([
      { id: expect.any(String), displayName: expect.any(String) },
    ]);
    const other = await rest(stack, c).post(`improvements/${id}/accept`, {});
    expect(other.status).toBe(403);
    expect(other.body.error).toMatchObject({
      code: 'forbidden',
      reason: 'not_reviewer',
      message: "Only this folder's reviewers can accept this",
    });
    const asker = await rest(stack, a).post(`improvements/${id}/accept`, {});
    expect(asker.status).toBe(403);
    expect(asker.body.error).toMatchObject({ code: 'forbidden', reason: 'own_proposal' });
    const reviewer = await rest(stack, b).post(`improvements/${id}/accept`, {});
    expect(reviewer.status, JSON.stringify(reviewer.body)).toBe(200);
    expect(reviewer.body.improvement.reviewers).toHaveLength(1);
    expect((await rest(stack, a).get(`files?path=${q(PTO)}`)).body.body).toBe('Twenty-five days');
    // An admin who is not a reviewer accepts too, and the asker may withdraw.
    const second = await propose('Thirty days');
    const refused = await rest(stack, c).post(`improvements/${second}/dismiss`, {});
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'forbidden', reason: 'not_reviewer' });
    expect((await rest(stack, admin).post(`improvements/${second}/accept`, {})).status).toBe(200);
    const third = await propose('Thirty-five days');
    const withdrawn = await rest(stack, a).post(`improvements/${third}/dismiss`, {});
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.reviewers).toHaveLength(1);
  });

  it('PUT reviewers and DELETE reviewers answer 403 to an editor and to an agent key, and 409 cannot_write for a reviewer who cannot edit the folder', async () => {
    const agent = await rest(stack, admin).post('agents', {
      name: 'admin-claude',
      owner: 'admin@test',
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    const key = await rest(stack, admin).post(`agents/${agent.body.id}/keys`, {});
    expect(key.status).toBe(201);
    for (const token of [a, key.body.key as string]) {
      const put = await rest(stack, token).put('reviewers', {
        path: 'handbook',
        principal: 'c@test',
      });
      expect(put.status).toBe(403);
      expect(put.body.error.code).toBe('forbidden');
      expect((await rest(stack, token).del(`reviewers?id=${entry}`)).status).toBe(403);
    }
    // An agent reads them, as it reads the folder.
    const read = await rest(stack, key.body.key).get(`reviewers?path=${q('handbook')}`);
    expect(read.status).toBe(200);
    expect(read.body.data).toHaveLength(1);
    // b@test is an editor with no grant on the restricted clients/acme.
    const cannot = await rest(stack, admin).put('reviewers', {
      path: 'clients/acme',
      principal: 'b@test',
    });
    expect(cannot.status).toBe(409);
    expect(cannot.body.error).toMatchObject({ code: 'conflict', reason: 'cannot_write' });
    expect((await rest(stack, admin).get(`reviewers?path=${q('clients/acme')}`)).body.data).toEqual(
      [],
    );
    // What the route's schema refuses, and what the function does.
    for (const body of [
      { path: 'handbook' },
      { path: 'handbook', principal: 'c@test', group: 'acme-team' },
      { path: PTO, principal: 'c@test' },
      { path: 'handbook', principal: 'nobody@test' },
      { path: 'handbook', group: 'no-such-group' },
    ]) {
      const bad = await rest(stack, admin).put('reviewers', body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('GET reviewers, PUT reviewers and DELETE reviewers answer a caller without access as they answer for a folder or an entry that does not exist', async () => {
    const onAcme = await rest(stack, admin).put('reviewers', {
      path: 'clients/acme',
      group: 'acme-team',
    });
    expect(onAcme.status, JSON.stringify(onAcme.body)).toBe(200);
    expect(onAcme.body).toMatchObject({
      principal: null,
      group: { displayName: 'acme-team' },
      canWrite: true,
    });
    const hiddenGet = await rest(stack, b).get(`reviewers?path=${q('clients/acme')}`);
    const missingGet = await rest(stack, b).get(`reviewers?path=${q('clients/nope')}`);
    expect(hiddenGet.status).toBe(404);
    expect(missingGet.status).toBe(404);
    expect(shown(hiddenGet, 'clients/acme')).toBe(shown(missingGet, 'clients/nope'));
    const hiddenPut = await rest(stack, b).put('reviewers', {
      path: 'clients/acme',
      principal: 'a@test',
    });
    const missingPut = await rest(stack, b).put('reviewers', {
      path: 'clients/nope',
      principal: 'a@test',
    });
    expect(hiddenPut.status).toBe(404);
    expect(missingPut.status).toBe(404);
    expect(shown(hiddenPut, 'clients/acme')).toBe(shown(missingPut, 'clients/nope'));
    const hiddenDel = await rest(stack, b).del(`reviewers?id=${onAcme.body.id}`);
    const missingDel = await rest(stack, b).del(`reviewers?id=${NOBODY}`);
    expect(hiddenDel.status).toBe(404);
    expect(missingDel.status).toBe(404);
    expect(shown(hiddenDel, onAcme.body.id)).toBe(shown(missingDel, NOBODY));
    // The entry is still there for those who can see the folder.
    expect(
      (await rest(stack, a).get(`reviewers?path=${q('clients/acme')}`)).body.data,
    ).toHaveLength(1);
  });

  it('DELETE reviewers removes the last reviewer, and the folder is back to any writer', async () => {
    expect((await rest(stack, admin).del(`reviewers?id=${entry}`)).status).toBe(204);
    expect((await rest(stack, admin).del(`reviewers?id=${entry}`)).status).toBe(404);
    expect((await rest(stack, c).get(`reviewers?path=${q('handbook')}`)).body).toEqual({
      data: [],
      inheritedFrom: null,
    });
    const id = await propose('Forty days');
    expect(
      (await rest(stack, c).get(`improvements?path=${q(PTO)}`)).body.data[0].reviewers,
    ).toEqual([]);
    expect((await rest(stack, c).post(`improvements/${id}/accept`, {})).status).toBe(200);
  });
});
