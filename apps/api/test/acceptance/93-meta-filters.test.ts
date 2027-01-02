// Web wiring, Stage 3, task 69b: GET tree with tag, sensitivity and review, GET tags and POST
// search with tags and sensitivity, over REST, and what each leaves out for a caller without access.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('Metadata filters over REST (web 69b)', () => {
  let stack: Stack;
  let a = '';
  let b = '';

  /** One node_meta row in kenso, written with the admin connection. */
  const meta = async (
    path: string,
    tags: string[],
    sensitivity: string | null,
    reviewBy: string | null,
  ) => {
    await stack.adminSql`
      insert into node_meta (node_id, workspace_id, tags, sensitivity, review_by, updated_by)
      select n.id, n.workspace_id, ${tags}::text[], ${sensitivity}, ${reviewBy}::date,
             n.owner_principal_id
        from nodes n join workspaces w on w.id = n.workspace_id
       where w.slug = 'kenso' and n.path = ${path} and n.deleted_at is null`;
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ a, b } = await setupKenso(stack));
    for (const [path, body] of [
      ['notes/plan.md', '# Plan\nRenewal pricing for Acme.'],
      ['notes/old.md', '# Old notes'],
    ] as const) {
      const put = await rest(stack, a).put('files', { path, body, baseVersion: 0 });
      if (put.status !== 200) throw new Error(`${path}: ${put.status} ${JSON.stringify(put.body)}`);
    }
    await stack.runJobs(); // indexes the new files for search
    await meta('notes/plan.md', ['policy'], 'internal', day(-1));
    await meta('clients/acme/overview.md', ['policy', 'acme'], 'confidential', day(-1));
  });
  afterAll(() => stack?.stop());

  const listed = async (token: string, query: string): Promise<string[]> => {
    const reply = await rest(stack, token).get(`tree?${query}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body.children.map((node: { path: string }) => node.path);
  };
  const shown = (reply: Reply, typed: string) =>
    JSON.stringify(reply.body).replaceAll(typed, '<path>');

  it('GET tree with tag, sensitivity and review leaves out what b may not read', async () => {
    const all = 'path=&recursive=true&kind=file';
    expect(await listed(b, `${all}&tag=policy`)).toEqual(['notes/plan.md']);
    expect(await listed(a, `${all}&tag=policy`)).toEqual([
      'clients/acme/overview.md',
      'notes/plan.md',
    ]);
    expect(await listed(b, `${all}&review=due`)).toEqual(['notes/plan.md']);
    expect(await listed(a, `${all}&review=due`)).toEqual([
      'clients/acme/overview.md',
      'notes/plan.md',
    ]);
    expect(await listed(b, `${all}&review=none`)).toEqual(['notes/old.md']);
    expect(await listed(b, `${all}&tag=policy,acme`)).toEqual([]);
    expect(await listed(a, `${all}&tag=policy,acme`)).toEqual(['clients/acme/overview.md']);
    expect(await listed(b, `${all}&sensitivity=confidential`)).toEqual([]);
    expect(await listed(a, `${all}&sensitivity=confidential,internal`)).toEqual([
      'clients/acme/overview.md',
      'notes/plan.md',
    ]);
    expect(await listed(b, 'path=notes&sensitivity=internal')).toEqual(['notes/plan.md']);
  });

  it("answers b's filtered GET tree of the restricted folder as a missing folder's", async () => {
    const hidden = await rest(stack, b).get('tree?path=clients/acme&recursive=true&tag=policy');
    const missing = await rest(stack, b).get('tree?path=clients/nothing&recursive=true&tag=policy');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(shown(hidden, 'clients/acme')).toBe(shown(missing, 'clients/nothing'));
  });

  it('GET tags counts only the nodes each caller may read', async () => {
    const tags = async (token: string) => {
      const reply = await rest(stack, token).get('tags');
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return reply.body.data;
    };
    expect(await tags(b)).toEqual([{ tag: 'policy', count: 1 }]);
    expect(await tags(a)).toEqual([
      { tag: 'policy', count: 2 },
      { tag: 'acme', count: 1 },
    ]);
  });

  it('POST search with tags or sensitivity finds a tagged file the caller may read, and nothing in the restricted folder', async () => {
    const find = async (token: string, filter: { tags?: string[]; sensitivity?: string[] }) => {
      const reply = await rest(stack, token).post('search', {
        query: 'renewal',
        mode: 'words',
        ...filter,
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return reply.body.data.map((result: { path: string }) => result.path).sort();
    };
    expect(await find(a, { tags: ['policy'] })).toEqual([
      'clients/acme/overview.md',
      'notes/plan.md',
    ]);
    expect(await find(b, { tags: ['policy'] })).toEqual(['notes/plan.md']);
    expect(await find(a, { tags: ['acme'] })).toEqual(['clients/acme/overview.md']);
    expect(await find(b, { tags: ['acme'] })).toEqual([]);
    expect(await find(a, { sensitivity: ['confidential'] })).toEqual(['clients/acme/overview.md']);
    expect(await find(b, { sensitivity: ['confidential'] })).toEqual([]);
    expect(await find(b, { sensitivity: ['internal'] })).toEqual(['notes/plan.md']);
  });

  it('refuses a bad tag, an unknown sensitivity and an unknown review with 400', async () => {
    for (const query of ['tag=Policy', 'sensitivity=secret', 'review=late']) {
      const reply = await rest(stack, b).get(`tree?path=&recursive=true&${query}`);
      expect([query, reply.status]).toEqual([query, 400]);
    }
    const bad = await rest(stack, b).post('search', { query: 'renewal', tags: ['Not OK'] });
    expect(bad.status).toBe(400);
  });
});
