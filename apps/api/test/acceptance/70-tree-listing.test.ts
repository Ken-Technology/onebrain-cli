// Web wiring, task 06: GET tree with recursive, kind, counts and paging, and what a caller
// without access gets (the reply for a missing folder).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

type Listed = {
  node: { path: string } | null;
  children: { path: string; name: string; fileCount: number | null }[];
  nextCursor: string | null;
};

describe('GET tree: recursive, kind, counts and paging (web 06)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    for (const path of [
      'clients/acme/plan.md',
      'notes/one.md',
      'notes/two.md',
      'notes/deep/three.md',
    ]) {
      const put = await rest(stack, a).put('files', { path, body: `# ${path}`, baseVersion: 0 });
      if (put.status !== 200) throw new Error(`${path}: ${put.status} ${JSON.stringify(put.body)}`);
    }
  });
  afterAll(() => stack?.stop());

  const list = async (token: string, query: string): Promise<Listed> => {
    const reply = await rest(stack, token).get(`tree?${query}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body as Listed;
  };
  const paths = (listed: Listed) => listed.children.map((node) => node.path);
  const shown = (reply: Reply, typed: string) =>
    JSON.stringify(reply.body).replaceAll(typed, '<path>');
  /** Follows nextCursor from the first page; answers the paths and the cursors it followed. */
  const pages = async (token: string, query: string, limit: number) => {
    const seen: string[] = [];
    const cursors: string[] = [];
    for (let page = 0; page < 10; page += 1) {
      const cursor = cursors.at(-1);
      const reply = await list(
        token,
        `${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(reply.children.length).toBeLessThanOrEqual(limit);
      seen.push(...paths(reply));
      if (reply.nextCursor === null) return { seen, cursors };
      cursors.push(reply.nextCursor);
    }
    throw new Error('More than 10 pages');
  };

  it('lists a level as before when no new parameter is given', async () => {
    const level = await list(a, 'path=notes');
    expect(level.children.map((node) => node.name)).toEqual(['deep', 'one.md', 'two.md']);
    expect(level.children.map((node) => node.fileCount)).toEqual([null, null, null]);
    expect(level.nextCursor).toBeNull();
  });

  it("answers b's recursive listing of a restricted folder as a missing folder's", async () => {
    const hidden = await rest(stack, b).get('tree?path=clients/acme&recursive=true');
    const missing = await rest(stack, b).get('tree?path=clients/nothing&recursive=true');
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(shown(hidden, 'clients/acme')).toBe(shown(missing, 'clients/nothing'));
  });

  it('leaves the restricted folder out of a recursive listing above it', async () => {
    expect(paths(await list(b, 'path=clients&recursive=true'))).toEqual([]);
    expect(paths(await list(a, 'path=clients&recursive=true'))).toEqual([
      'clients/acme',
      'clients/acme/overview.md',
      'clients/acme/plan.md',
    ]);
  });

  it('counts only the files each caller may read', async () => {
    const counts = async (token: string) =>
      Object.fromEntries(
        (await list(token, 'path=&counts=true')).children.map((node) => [
          node.path,
          node.fileCount,
        ]),
      );
    expect(await counts(b)).toEqual({ clients: 0, notes: 3, sessions: 0 });
    expect(await counts(a)).toEqual({ clients: 2, notes: 3, sessions: 0 });
  });

  it('pages a recursive file listing to the same list, sorted by name or by change', async () => {
    for (const sort of ['name', 'updated']) {
      const query = `path=&recursive=true&kind=file&sort=${sort}`;
      const whole = paths(await list(admin, query));
      expect(whole).toHaveLength(5);
      expect((await pages(admin, query, 2)).seen).toEqual(whole);
    }
  });

  it('refuses counts on a recursive listing and a cursor that does not decode', async () => {
    const both = await rest(stack, a).get('tree?path=&recursive=true&counts=true');
    expect(both.status).toBe(400);
    expect(both.body.error.code).toBe('invalid_request');
    const bad = await rest(stack, a).get('tree?path=&recursive=true&cursor=nope');
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toBe('cursor is not valid');
  });

  it('pages through paths of almost 1,024 characters, whose cursors pass 200 characters', async () => {
    // long/ and four parts of 240 characters: each file's path is about 975 characters.
    const folder = ['long', ...['a', 'b', 'c', 'd'].map((letter) => letter.repeat(240))].join('/');
    for (const name of ['one.md', 'two.md', 'three.md']) {
      const path = `${folder}/${name}`;
      const put = await rest(stack, a).put('files', { path, body: `# ${name}`, baseVersion: 0 });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
    }
    const query = 'path=long&recursive=true&kind=file';
    const whole = paths(await list(a, query));
    expect(whole.map((path) => path.slice(folder.length + 1))).toEqual([
      'one.md',
      'three.md',
      'two.md',
    ]);
    const { seen, cursors } = await pages(a, query, 1);
    expect(seen).toEqual(whole);
    expect(cursors).toHaveLength(2);
    expect(Math.min(...cursors.map((cursor) => cursor.length))).toBeGreaterThan(200);
  });
});
