// Web wiring, tasks 07 and 08 (DEV-11994): POST nodes/move over REST. A caller without access
// gets the reply a missing thing gets, and a move never opens a file its mover does not manage.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  brokenNodes,
  holdAudit,
  untilWaiting,
} from '../../../../packages/domain/test/tree-invariant.ts';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md'; // setupKenso writes it as a@test
const q = encodeURIComponent;
const typed = (reply: Reply, path: string) => JSON.stringify(reply.body).replaceAll(path, '<path>');

describe('moving a file (web 07)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  const move = (token: string, path: string, to: string, workspace = 'kenso') =>
    rest(stack, token, workspace).post('nodes/move', { path, to });
  const put = async (token: string, path: string, workspace = 'kenso') => {
    const reply = await rest(stack, token, workspace).put('files', {
      path,
      body: `body of ${path}`,
      baseVersion: 0,
    });
    if (reply.status !== 200)
      throw new Error(`${path}: ${reply.status} ${JSON.stringify(reply.body)}`);
  };
  const status = async (token: string, path: string) =>
    (await rest(stack, token).get(`files?path=${q(path)}`)).status;

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    await put(admin, 'notes/b.md');
    await put(admin, 'notes/taken.md');
    await put(a, 'me/private.md');
    const grant = await rest(stack, admin).put('grants', {
      path: 'notes/b.md',
      principal: 'b@test',
      role: 'manage',
    });
    if (grant.status !== 200) throw new Error(`grant: ${grant.status}`);
  });
  afterAll(() => stack?.stop());

  it('POST nodes/move: a hidden file and a missing one beside it answer the same 404', async () => {
    const nothing = 'clients/acme/nothing.md';
    const hidden = await move(b, OVERVIEW, 'notes/overview.md');
    const missing = await move(b, nothing, 'notes/overview.md');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(hidden.body.error.code).toBe('not_found');
    expect(typed(hidden, OVERVIEW)).toBe(typed(missing, nothing));
  });

  it('a hidden target folder and a missing one answer the same 404, and the file stays', async () => {
    const hidden = await move(b, 'notes/b.md', 'clients/acme/b.md');
    const missing = await move(b, 'notes/b.md', 'clients/nothing/b.md');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(typed(hidden, 'clients/acme/b.md')).toBe(typed(missing, 'clients/nothing/b.md'));
    expect(await status(b, 'notes/b.md')).toBe(200);
  });

  it('an editor of a restricted folder cannot move a file out of it, so nobody new reads it', async () => {
    const reply = await move(a, OVERVIEW, 'notes/overview.md');
    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe('forbidden');
    expect(await status(a, OVERVIEW)).toBe(200);
    expect(await status(b, OVERVIEW)).toBe(404);
    expect(await status(b, 'notes/overview.md')).toBe(404);
  });

  it('an admin renames it: one node moved, the body and the history are at the new path', async () => {
    const summary = 'clients/acme/summary.md';
    const reply = await move(admin, OVERVIEW, summary);
    expect(reply.status).toBe(200);
    expect(reply.body.moved).toBe(1);
    expect(reply.body.node).toMatchObject({ path: summary, name: 'summary.md', kind: 'file' });
    expect(await status(admin, OVERVIEW)).toBe(404);
    const file = await rest(stack, a).get(`files?path=${q(summary)}`);
    expect(file.body.body).toBe('# Acme\nRenewal is in March.');
    const versions = await rest(stack, a).get(`files/versions?path=${q(summary)}`);
    expect(versions.body.data).toHaveLength(1);
  });

  it('an admin moves it to an open folder, and now everyone reads it', async () => {
    const reply = await move(admin, 'clients/acme/summary.md', 'notes/summary.md');
    expect(reply.status).toBe(200);
    expect(reply.body.node.restricted).toBe(false);
    expect(await status(b, 'notes/summary.md')).toBe(200);
  });

  it('answers 409 when the new path is taken, and 400 for a move across me/', async () => {
    const taken = await move(admin, 'notes/summary.md', 'notes/taken.md');
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('conflict');
    const across = await move(a, 'me/private.md', 'notes/private.md');
    expect(across.status).toBe(400);
    expect(across.body.error.code).toBe('invalid_request');
    expect(await status(b, 'notes/private.md')).toBe(404);
  });

  // Its own workspace: a revoked key locks every content call of the workspace for good.
  it('answers 423 after the workspace key is revoked, and moves nothing', async () => {
    const created = await runCli(stack, ['admin', 'workspace', 'create', 'vault'], {
      token: admin,
    });
    if (created.code !== 0) throw new Error(`workspace: ${created.stderr}`);
    await put(admin, 'notes/kept.md', 'vault');
    const paths = async () =>
      (
        await stack.adminSql`
          select n.path from nodes n join workspaces w on w.id = n.workspace_id
           where w.slug = 'vault' and n.kind = 'file' and n.deleted_at is null`
      ).map((row) => row.path);
    expect(await paths()).toEqual(['notes/kept.md']);
    expect((await rest(stack, admin, 'vault').post('key/revoke')).status).toBe(200);
    const reply = await move(admin, 'notes/kept.md', 'notes/gone.md', 'vault');
    expect(reply.status).toBe(423);
    expect(reply.body.error.code).toBe('key_revoked');
    expect(await paths()).toEqual(['notes/kept.md']);
  });
});

describe('moving a folder (web 08)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  const move = (token: string, path: string, to: string) =>
    rest(stack, token).post('nodes/move', { path, to });
  const status = async (token: string, path: string) =>
    (await rest(stack, token).get(`files?path=${q(path)}`)).status;

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const put = await rest(stack, a).put('files', {
      path: 'clients/acme/deals/q3.md',
      body: 'Q3 deals.',
      baseVersion: 0,
    });
    if (put.status !== 200) throw new Error(`q3.md: ${put.status} ${JSON.stringify(put.body)}`);
    const notes = await rest(stack, admin).post('folders', { path: 'notes' });
    if (notes.status !== 201) throw new Error(`notes: ${notes.status}`);
    // clients/globex is restricted and b@test manages it. b@test is an editor, not an admin.
    const globex = await rest(stack, admin).post('folders', {
      path: 'clients/globex',
      access: 'restricted',
    });
    if (globex.status !== 201) throw new Error(`globex: ${globex.status}`);
    const grant = await rest(stack, admin).put('grants', {
      path: 'clients/globex',
      principal: 'b@test',
      role: 'manage',
    });
    if (grant.status !== 200) throw new Error(`grant: ${grant.status}`);
  });
  afterAll(() => stack?.stop());

  it('a hidden folder and a missing one beside it answer the same 404', async () => {
    const hidden = await move(b, 'clients/acme', 'notes/acme');
    const missing = await move(b, 'clients/nothing', 'notes/acme');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(typed(hidden, 'clients/acme')).toBe(typed(missing, 'clients/nothing'));
  });

  it('an editor of a restricted folder cannot move it or a folder in it, so nobody new reads its files', async () => {
    for (const reply of [
      await move(a, 'clients/acme', 'notes/acme'),
      await move(a, 'clients/acme/deals', 'notes/deals'),
    ]) {
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe('forbidden');
    }
    expect(await status(a, 'clients/acme/deals/q3.md')).toBe(200);
    expect(await status(b, 'clients/acme/deals/q3.md')).toBe(404);
    expect(await status(b, 'notes/deals/q3.md')).toBe(404);
  });

  it('a manager who is not an admin renames a folder, and cannot bring a restricted one where they only edit', async () => {
    const out = await move(b, 'clients/globex', 'notes/globex');
    expect(out.status).toBe(403);
    expect(out.body.error.code).toBe('forbidden');
    const renamed = await move(b, 'clients/globex', 'clients/globex-inc');
    expect(renamed.status).toBe(200);
    expect(renamed.body.moved).toBe(1);
    expect(renamed.body.node).toMatchObject({
      path: 'clients/globex-inc',
      kind: 'folder',
      level: 'manage',
      restricted: true,
    });
  });

  it('an admin renames the restricted folder: four nodes move, its readers keep it, nobody else gets it', async () => {
    const reply = await move(admin, 'clients/acme', 'clients/acme-corp');
    expect(reply.status).toBe(200);
    expect(reply.body.moved).toBe(4); // the folder, overview.md, deals, q3.md
    expect(reply.body.node).toMatchObject({ path: 'clients/acme-corp', kind: 'folder' });
    expect(await status(a, 'clients/acme-corp/overview.md')).toBe(200);
    expect(await status(a, 'clients/acme/overview.md')).toBe(404);
    expect(await status(b, 'clients/acme-corp/overview.md')).toBe(404);
  });

  it('an admin moves a folder out from under it, and now everyone reads what is in it', async () => {
    const reply = await move(admin, 'clients/acme-corp/deals', 'notes/deals');
    expect(reply.status).toBe(200);
    expect(reply.body.moved).toBe(2);
    expect(reply.body.node.restricted).toBe(false);
    expect(await status(b, 'notes/deals/q3.md')).toBe(200);
  });

  it('answers 409 when the new path is taken and 400 for a move into itself', async () => {
    const taken = await move(admin, 'notes/deals', 'clients');
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('conflict');
    const inside = await move(admin, 'notes', 'notes/deals/notes');
    expect(inside.status).toBe(400);
    expect(inside.body.error.code).toBe('invalid_request');
  });

  // Task 08b (DEV-12104). The first request runs up to its audit event and stops there, because
  // this test holds the workspace's audit lock: its rows are locked and nothing is committed.
  // The second starts then, and both finish once Postgres shows it waiting for the first.
  describe('a write into a folder that another request is moving or deleting (web 08b)', () => {
    const FOLDER_CHANGED = 'That folder was moved or deleted while you were saving. Try again.';
    let workspaceId = '';
    let aId = '';
    const eventsOfA = async () => {
      const [found] = await stack.adminSql`
        select count(*)::int as n from audit_events where actor_principal_id = ${aId}`;
      return found?.n as number;
    };
    const race = async (first: () => Promise<Reply>, then: () => Promise<Reply>) => {
      const audit = await holdAudit(stack.adminSql, workspaceId);
      const one = first();
      let two: Promise<Reply> | undefined;
      try {
        await untilWaiting(stack.adminSql, 1);
        two = then();
        // The second waits for a row the first holds, not for the audit lock.
        expect(await untilWaiting(stack.adminSql, 2)).toEqual([
          'advisory',
          expect.stringMatching(/^(transactionid|tuple)$/),
        ]);
      } finally {
        await audit.release();
      }
      return Promise.all([one, two as Promise<Reply>]);
    };
    const folder = async (path: string, access?: 'restricted') => {
      const made = await rest(stack, admin).post('folders', { path, access });
      if (made.status !== 201) throw new Error(`${path}: ${made.status}`);
    };

    beforeAll(async () => {
      const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
      const [person] = await stack.adminSql`select id from principals where email = 'a@test'`;
      [workspaceId, aId] = [workspace?.id, person?.id];
      await folder('racing/vault', 'restricted');
      for (const name of ['one', 'two', 'three']) await folder(`racing/${name}`);
    });

    it('PUT files into a folder on its way under a restricted one answers 409, and writes nothing', async () => {
      const before = await eventsOfA();
      const [moved, put] = await race(
        () => move(admin, 'racing/one', 'racing/vault/one'),
        () =>
          rest(stack, a).put('files', { path: 'racing/one/new.md', body: 'New', baseVersion: 0 }),
      );
      expect(moved.status).toBe(200);
      expect(put.status).toBe(409);
      expect(put.body).toEqual({ error: { code: 'conflict', message: FOLDER_CHANGED } });
      // Not at the old place, where a@test could read it, and not at the new one.
      expect(await status(admin, 'racing/one/new.md')).toBe(404);
      expect(await status(admin, 'racing/vault/one/new.md')).toBe(404);
      expect(await eventsOfA()).toBe(before);
      // Sent again, it does what it would have done had the move come first: a new folder.
      const again = await rest(stack, a).put('files', {
        path: 'racing/one/new.md',
        body: 'New',
        baseVersion: 0,
      });
      expect(again.status).toBe(200);
      expect(await brokenNodes(stack.adminSql, workspaceId)).toEqual([]);
    });

    it('POST folders into a folder on its way answers 409 too', async () => {
      const before = await eventsOfA();
      const [moved, made] = await race(
        () => move(admin, 'racing/two', 'racing/vault/two'),
        () => rest(stack, a).post('folders', { path: 'racing/two/made' }),
      );
      expect([moved.status, made.status]).toEqual([200, 409]);
      expect(made.body).toEqual({ error: { code: 'conflict', message: FOLDER_CHANGED } });
      expect(await eventsOfA()).toBe(before);
      expect(await brokenNodes(stack.adminSql, workspaceId)).toEqual([]);
    });

    it('PUT files into a folder being deleted answers 409, and no file is left under it', async () => {
      const [deleted, put] = await race(
        () => rest(stack, admin).del(`nodes?path=${q('racing/three')}`),
        () =>
          rest(stack, a).put('files', { path: 'racing/three/new.md', body: 'New', baseVersion: 0 }),
      );
      expect(deleted.status).toBe(204);
      expect(put.status).toBe(409);
      expect(put.body).toEqual({ error: { code: 'conflict', message: FOLDER_CHANGED } });
      expect(await status(admin, 'racing/three/new.md')).toBe(404);
      expect(await brokenNodes(stack.adminSql, workspaceId)).toEqual([]);
    });
  });
});
