// Web wiring, task 09: sizes on new versions, the improvement behind a version, a write that asks
// for review (PUT files with propose: true), which is refused (DEV-32642), and what a caller
// without access gets (a missing file's reply).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const PATH = 'notes/size.md';
const q = encodeURIComponent;

describe('file sizes, improvementId and propose (web 09)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let viewer = '';
  let asked = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const added = await runCli(stack, ['admin', 'members', 'add', 'v@test', '--role', 'viewer'], {
      token: admin,
    });
    if (added.code !== 0) throw new Error(`members add: ${added.stderr}`);
    viewer = await stack.token('v@test');
  });
  afterAll(() => stack?.stop());

  const shown = (reply: Reply, typed: string) =>
    JSON.stringify(reply.body).replaceAll(typed, '<path>');

  it('a write and the versions list carry the size in bytes', async () => {
    const put = await rest(stack, a).put('files', { path: PATH, body: 'héllo', baseVersion: 0 });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.sizeBytes).toBe(6);
    const listed = await rest(stack, a).get(`files/versions?path=${q(PATH)}`);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual([
      expect.objectContaining({ version: 1, sizeBytes: 6, improvementId: null }),
    ]);
  });

  it('PUT files with propose is refused with 403: the file is unchanged and nothing waits', async () => {
    const put = await rest(stack, a).put('files', {
      path: PATH,
      body: 'héllo again',
      baseVersion: 1,
      propose: true,
      why: 'Check the greeting',
    });
    expect(put.status, JSON.stringify(put.body)).toBe(403);
    expect(put.body.error).toMatchObject({
      code: 'forbidden',
      message: 'This folder takes changes from people only. Save it as a memory instead.',
    });
    expect((await rest(stack, a).get(`files?path=${q(PATH)}`)).body.version).toBe(1);
    expect((await rest(stack, a).get('improvements?status=all')).body.data).toEqual([]);
  });

  it('an ask stored before that names who asked', async () => {
    const stored = await stack.propose(a, {
      path: PATH,
      body: 'héllo again',
      baseVersion: 1,
      propose: true,
      why: 'Check the greeting',
    });
    expect(stored).toMatchObject({ status: 'pending', path: PATH, why: 'Check the greeting' });
    asked = stored.id;
    // The person who asked is stored as the asker, so they cannot accept it themselves.
    const [row] = await stack.adminSql<{ email: string }[]>`
      select p.email from improvements i join principals p on p.id = i.asked_by
       where i.id = ${asked}`;
    expect(row?.email).toBe('a@test');
  });

  it('a viewer cannot ask, and nothing under me/ is proposed', async () => {
    const fromViewer = await rest(stack, viewer).put('files', {
      path: PATH,
      body: 'v',
      baseVersion: 1,
      propose: true,
    });
    expect(fromViewer.status).toBe(403);
    expect(fromViewer.body.error.code).toBe('forbidden');
    const mine = await rest(stack, a).put('files', {
      path: 'me/draft.md',
      body: 'x',
      baseVersion: 0,
      propose: true,
    });
    expect(mine.status).toBe(400);
    expect(mine.body.error.code).toBe('invalid_request');
  });

  it('the person who asked cannot accept it themselves; another reviewer can', async () => {
    const own = await rest(stack, a).post(`improvements/${asked}/accept`, {});
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect(own.body.error).toMatchObject({ code: 'forbidden', reason: 'own_proposal' });
    const still = await rest(stack, admin).get(`improvements/${asked}`);
    expect(still.body.status).toBe('pending');
  });

  it('the accepted version names its improvement and has a size', async () => {
    const accepted = await rest(stack, admin).post(`improvements/${asked}/accept`, {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.file).toMatchObject({ version: 2, sizeBytes: 12 });
    const listed = await rest(stack, a).get(`files/versions?path=${q(PATH)}`);
    expect(listed.body.data[0]).toMatchObject({
      version: 2,
      changeKind: 'improvement',
      improvementId: asked,
      sizeBytes: 12,
    });
  });

  it('a version from before has no size, and a restore of it has one', async () => {
    await stack.adminSql`
      update file_versions set size_bytes = null
       where version = 1
         and node_id = (select id from nodes where path = ${PATH} and deleted_at is null)`;
    const old = await rest(stack, a).get(`files?path=${q(PATH)}&version=1`);
    expect(old.status).toBe(200);
    expect(old.body.sizeBytes).toBeNull();
    const restored = await rest(stack, a).post('files/restore', { path: PATH, version: 1 });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({ version: 3, sizeBytes: 6 });
  });

  it('a key that may write and not read restores a version and gets the file without its text', async () => {
    // DEV-38181: the restore answered the old version's text, which GET files refuses such a key.
    const agent = await rest(stack, a).post('agents', { name: 'board', owner: 'a@test' });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    const given = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {
      scopes: ['write'],
    });
    expect(given.status, JSON.stringify(given.body)).toBe(201);
    const key = rest(stack, given.body.key);
    expect((await key.get(`files?path=${q(PATH)}`)).status).toBe(403);
    const before = await rest(stack, a).get(`files?path=${q(PATH)}`);

    const restored = await key.post('files/restore', { path: PATH, version: 1 });

    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    const now = await rest(stack, a).get(`files?path=${q(PATH)}`);
    expect(now.body).toMatchObject({
      version: before.body.version + 1,
      changeKind: 'restore',
      body: 'héllo',
    });
    // `why` is what only a read answers.
    expect(restored.body).toEqual({ ...now.body, why: undefined, body: '' });
  });

  it("answers b's reads of a hidden file as a missing file's", async () => {
    const hidden = 'clients/acme/overview.md';
    const missing = 'clients/acme/nothing.md';
    for (const route of ['files', 'files/versions']) {
      const one = await rest(stack, b).get(`${route}?path=${q(hidden)}`);
      const two = await rest(stack, b).get(`${route}?path=${q(missing)}`);
      expect(one.status, route).toBe(404);
      expect(two.status, route).toBe(404);
      expect(shown(one, hidden), route).toBe(shown(two, missing));
    }
  });

  it("answers b's ask on a hidden file as a missing file's", async () => {
    const hidden = 'clients/acme/overview.md';
    const missing = 'clients/acme/nothing.md';
    const ask = (path: string) =>
      rest(stack, b).put('files', { path, body: 'x', baseVersion: 1, propose: true });
    const one = await ask(hidden);
    const two = await ask(missing);
    expect(one.status).toBe(two.status);
    expect(one.status).toBe(404);
    expect(shown(one, hidden)).toBe(shown(two, missing));
  });
});
