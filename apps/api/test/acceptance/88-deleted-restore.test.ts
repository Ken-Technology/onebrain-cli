// Web wiring, Stage 3, task 65: GET deleted and POST deleted/restore over REST, and what a caller
// who may not restore a row gets: the list without it, and the 404 of an id nobody has.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const q = encodeURIComponent;
const NOBODY = '00000000-0000-4000-8000-000000000000';

describe('Deleted nodes and restore over REST (web 65)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    for (const [path, body] of [
      ['handbook/pto.md', 'Twenty days a year'],
      ['handbook/old/a.md', 'Alpha notes'],
      ['handbook/old/b.md', 'Beta notes'],
    ] as const) {
      const put = await rest(stack, a).put('files', { path, body, baseVersion: 0 });
      if (put.status !== 200) throw new Error(`${path}: ${put.status} ${JSON.stringify(put.body)}`);
    }
    await stack.runJobs();
  });
  afterAll(() => stack?.stop());

  type Row = { id: string; path: string; count: number; deletedAt: string; purgeAt: string };
  const deleted = async (token: string, under?: string) => {
    const reply = await rest(stack, token).get(under ? `deleted?under=${q(under)}` : 'deleted');
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body.data as Row[];
  };
  const shown = (reply: Reply, id: string) => JSON.stringify(reply.body).replaceAll(id, '<id>');

  it('GET deleted lists a deleted file to its editors, and POST deleted/restore brings it back at the same version, findable again', async () => {
    expect((await rest(stack, a).del(`nodes?path=${q('handbook/pto.md')}`)).status).toBe(204);
    await stack.runJobs();
    const gone = await rest(stack, a).post('search', { query: 'Twenty days', mode: 'words' });
    expect(JSON.stringify(gone.body)).not.toContain('handbook/pto.md');
    const [row] = await deleted(a, 'handbook');
    expect(row).toMatchObject({
      kind: 'file',
      name: 'pto.md',
      path: 'handbook/pto.md',
      visibility: 'workspace',
      count: 1,
    });
    const kept =
      new Date(row?.purgeAt as string).getTime() - new Date(row?.deletedAt as string).getTime();
    expect(kept).toBe(30 * 24 * 60 * 60 * 1000);
    // The other editor edits the file too, so it is theirs to bring back as well.
    expect((await deleted(b, 'handbook')).map((one) => one.id)).toEqual([row?.id]);
    const restored = await rest(stack, a).post('deleted/restore', { id: row?.id });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({
      restored: 1,
      node: { id: row?.id, path: 'handbook/pto.md', currentVersion: 1 },
    });
    const file = await rest(stack, a).get(`files?path=${q('handbook/pto.md')}`);
    expect(file.body).toMatchObject({ version: 1, body: 'Twenty days a year' });
    await stack.runJobs();
    const found = await rest(stack, a).post('search', { query: 'Twenty days', mode: 'words' });
    expect(JSON.stringify(found.body)).toContain('handbook/pto.md');
    expect(await deleted(a, 'handbook')).toEqual([]);
    // Brought back once: the same id again is the 404 of an id nobody has.
    const again = await rest(stack, a).post('deleted/restore', { id: row?.id });
    const unknown = await rest(stack, a).post('deleted/restore', { id: NOBODY });
    expect(again.status).toBe(404);
    expect(shown(again, row?.id as string)).toBe(shown(unknown, NOBODY));
  });

  it('GET deleted shows a deleted folder as one row to its manager and to nobody else, and their POST deleted/restore answers as for an id nobody has', async () => {
    expect((await rest(stack, admin).del(`nodes?path=${q('handbook/old')}`)).status).toBe(204);
    const [row] = await deleted(admin, 'handbook');
    expect(row).toMatchObject({ path: 'handbook/old', count: 3 });
    const id = row?.id as string;
    // An editor edits files in handbook/ and manages nothing: the folder is not theirs to restore.
    for (const token of [a, b]) {
      expect(await deleted(token, 'handbook')).toEqual([]);
      const refused = await rest(stack, token).post('deleted/restore', { id });
      const unknown = await rest(stack, token).post('deleted/restore', { id: NOBODY });
      expect(refused.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(refused.body.error.code).toBe('not_found');
      expect(shown(refused, id)).toBe(shown(unknown, NOBODY));
    }
    // The path is taken: 409, and nothing comes back.
    expect((await rest(stack, admin).post('folders', { path: 'handbook/old' })).status).toBe(201);
    const taken = await rest(stack, admin).post('deleted/restore', { id });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatchObject({ code: 'conflict', reason: 'path_taken' });
    expect((await rest(stack, a).get(`files?path=${q('handbook/old/b.md')}`)).status).toBe(404);
    expect((await rest(stack, admin).del(`nodes?path=${q('handbook/old')}`)).status).toBe(204);
    const back = await rest(stack, admin).post('deleted/restore', { id });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body).toMatchObject({ restored: 3, node: { id, kind: 'folder' } });
    expect((await rest(stack, a).get(`files?path=${q('handbook/old/b.md')}`)).body.body).toBe(
      'Beta notes',
    );
  });

  it('hides a file deleted in a restricted folder from a member with no access there', async () => {
    const path = 'clients/acme/overview.md';
    expect((await rest(stack, a).del(`nodes?path=${q(path)}`)).status).toBe(204);
    const [row] = await deleted(a, 'clients/acme');
    expect(row?.path).toBe(path);
    // For b the folder lists as one that is not there, and the whole list does not hold the file.
    expect(await deleted(b, 'clients/acme')).toEqual(await deleted(b, 'clients/nowhere'));
    expect((await deleted(b)).map((one) => one.path)).not.toContain(path);
    const refused = await rest(stack, b).post('deleted/restore', { id: row?.id });
    const unknown = await rest(stack, b).post('deleted/restore', { id: NOBODY });
    expect(refused.status).toBe(404);
    expect(shown(refused, row?.id as string)).toBe(shown(unknown, NOBODY));
    expect((await rest(stack, a).post('deleted/restore', { id: row?.id })).status).toBe(200);
    expect((await rest(stack, a).get(`files?path=${q(path)}`)).status).toBe(200);
  });

  it('gives an agent key an empty list and 403 on restore', async () => {
    const agent = await rest(stack, admin).post('agents', {
      name: 'admin-claude',
      owner: 'admin@test',
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    const key = await rest(stack, admin).post(`agents/${agent.body.id}/keys`, {});
    expect(key.status).toBe(201);
    expect((await rest(stack, a).del(`nodes?path=${q('handbook/pto.md')}`)).status).toBe(204);
    const [row] = await deleted(admin, 'handbook');
    expect(row?.path).toBe('handbook/pto.md');
    const listed = await rest(stack, key.body.key).get('deleted');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ data: [], nextCursor: null });
    const refused = await rest(stack, key.body.key).post('deleted/restore', { id: row?.id });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('forbidden');
  });

  it('pages GET deleted newest first by its cursor, and answers 400 for a cursor that does not parse', async () => {
    // The admin is listed two deletes under handbook/: pto.md, and the empty folder that held
    // handbook/old's path for a moment.
    const first = await rest(stack, admin).get(`deleted?under=handbook&limit=1`);
    expect(first.status).toBe(200);
    expect(first.body.data.map((one: Row) => one.path)).toEqual(['handbook/pto.md']);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await rest(stack, admin).get(
      `deleted?under=handbook&limit=1&cursor=${q(first.body.nextCursor)}`,
    );
    expect(second.body.data.map((one: Row) => one.path)).toEqual(['handbook/old']);
    expect(second.body.nextCursor).toBeNull();
    const bad = await rest(stack, admin).get('deleted?cursor=nope');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_request');
  });

  it('answers 404 for a row deleted 31 days ago, before any purge ran', async () => {
    const [row] = await deleted(admin, 'handbook');
    expect(row?.path).toBe('handbook/pto.md');
    await stack.adminSql`update nodes set deleted_at = now() - interval '31 days' where id = ${row?.id ?? ''}`;
    expect((await deleted(admin, 'handbook')).map((one) => one.id)).not.toContain(row?.id);
    const refused = await rest(stack, admin).post('deleted/restore', { id: row?.id });
    const unknown = await rest(stack, admin).post('deleted/restore', { id: NOBODY });
    expect(refused.status).toBe(404);
    expect(shown(refused, row?.id as string)).toBe(shown(unknown, NOBODY));
  });
});
