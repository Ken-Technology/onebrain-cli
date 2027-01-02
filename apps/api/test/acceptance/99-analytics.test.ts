// Task 72a: GET analytics/overview, GET analytics/files, GET analytics/file and GET analytics/review
// read activity_daily and node_meta, never the audit log's rows. Counts are inserted as the owner
// role, as the activity rollup writes them. b@test is outside acme-team and cannot read
// clients/acme: a file there is in none of b@test's lists, and its numbers answer b@test what a
// missing file answers. Only a workspace admin sees who read a file. A person who is not a member
// of a workspace gets what a workspace that does not exist gets.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md'; // setupKenso wrote it: a@test reads it, b@test does not
const q = encodeURIComponent;
/** A reply with the typed path replaced: a hidden path must answer what a missing one does. */
const shape = (reply: Reply, typed: string) => ({
  status: reply.status,
  body: JSON.parse(JSON.stringify(reply.body).replaceAll(typed, '<typed>')),
});

describe('99. analytics of content: totals for every member, files by who may read them (web 72a)', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  const ids = { ws: '', a: '', b: '', overview: '', plan: '' };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const other = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
      token: tokens.admin,
    });
    if (other.code !== 0) throw new Error(other.stderr);
    const plan = await rest(stack, tokens.admin).put('files', {
      path: 'notes/plan.md',
      body: '# Plan',
      baseVersion: 0,
    });
    expect(plan.status).toBe(200);
    const [row] = await stack.adminSql`
      select w.id as ws,
             (select id from principals where email = 'a@test') as a,
             (select id from principals where email = 'b@test') as b,
             (select id from nodes where workspace_id = w.id and path = ${OVERVIEW}) as overview,
             (select id from nodes where workspace_id = w.id and path = 'notes/plan.md') as plan
        from workspaces w where w.slug = 'kenso'`;
    Object.assign(ids, row);
    const add = (
      kind: string,
      actor: string,
      resource: string | null,
      count: number,
      via = 'rest',
    ) =>
      stack.adminSql`
        insert into activity_daily (workspace_id, day, kind, actor_id, via, resource_id, count, last_at)
        values (${ids.ws}, (now() at time zone 'UTC')::date, ${kind}, ${actor}, ${via}, ${resource}, ${count}, now())`;
    await add('file_read', ids.a, ids.overview, 2);
    await add('file_read', ids.b, ids.plan, 1, 'mcp');
    await add('search', ids.a, null, 3);
    await add('search_empty', ids.a, null, 1);
  });
  afterAll(() => stack?.stop());
  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);

  it('GET analytics/overview: any member reads the workspace totals, with every field; days is 7, 30 or 90', async () => {
    const reply = await as(tokens.b).get('analytics/overview');
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      from: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      to: new Date().toISOString().slice(0, 10),
      totals: {
        searches: 3,
        emptySearches: 1,
        fileReads: 3,
        skillReads: 0,
        memoriesSaved: 0,
        accepted: 0,
        dismissed: 0,
        activePeople: 2,
      },
      byDay: expect.any(Array),
      byChannel: [
        { via: 'rest', searches: 3, fileReads: 2, skillReads: 0 },
        { via: 'mcp', searches: 0, fileReads: 1, skillReads: 0 },
        { via: 'cli', searches: 0, fileReads: 0, skillReads: 0 },
        { via: 'desktop', searches: 0, fileReads: 0, skillReads: 0 },
        { via: 'unknown', searches: 0, fileReads: 0, skillReads: 0 },
      ],
      loop: { proposed: 0, accepted: 0, dismissed: 0 },
      complete: expect.any(Boolean),
    });
    expect(reply.body.byDay).toHaveLength(30);
    expect((await as(tokens.b).get('analytics/overview?days=7')).body.byDay).toHaveLength(7);
    expect((await as(tokens.b).get('analytics/overview?days=5')).status).toBe(400);
  });

  it('GET analytics/files: each member sees the files they can read, most read first', async () => {
    const files = async (token: string, query = '') =>
      (await as(token).get(`analytics/files${query}`)).body.data.map(
        (row: { node: { path: string }; reads: number }) => [row.node.path, row.reads],
      );
    expect(await files(tokens.a)).toEqual([
      [OVERVIEW, 2],
      ['notes/plan.md', 1],
    ]);
    expect(await files(tokens.b)).toEqual([['notes/plan.md', 1]]);
    expect(await files(tokens.a, `?folder=${q('clients/acme')}`)).toEqual([[OVERVIEW, 2]]);
    const hidden = shape(
      await as(tokens.b).get(`analytics/files?folder=${q('clients/acme')}`),
      'clients/acme',
    );
    expect(hidden).toEqual(
      shape(
        await as(tokens.b).get(`analytics/files?folder=${q('clients/nothing')}`),
        'clients/nothing',
      ),
    );
    expect(hidden.status).toBe(404);
  });

  it('GET analytics/file: a reader gets the numbers, an admin also gets who read it, anyone else gets what a missing file gets', async () => {
    const forA = await as(tokens.a).get(`analytics/file?path=${q(OVERVIEW)}`);
    expect(forA.status).toBe(200);
    expect(forA.body).toMatchObject({ reads: 2, readers: 1, people: null });
    expect(forA.body.byDay).toHaveLength(30);
    const forAdmin = await as(tokens.admin).get(`analytics/file?path=${q(OVERVIEW)}`);
    expect(forAdmin.body.people).toEqual([
      {
        person: { id: ids.a, displayName: expect.any(String) },
        reads: 2,
        lastReadAt: expect.any(String),
      },
    ]);
    const hidden = shape(await as(tokens.b).get(`analytics/file?path=${q(OVERVIEW)}`), OVERVIEW);
    expect(hidden).toEqual(
      shape(
        await as(tokens.b).get(`analytics/file?path=${q('clients/acme/nothing.md')}`),
        'clients/acme/nothing.md',
      ),
    );
    expect(hidden.status).toBe(404);
  });

  it('GET analytics/review: counts the files each member can read by review state', async () => {
    await stack.adminSql`
      insert into node_meta (node_id, workspace_id, review_by, updated_by)
      values (${ids.overview}, ${ids.ws}, (now() at time zone 'UTC')::date - 1, ${ids.a})`;
    expect((await as(tokens.a).get('analytics/review')).body).toEqual({
      files: 2,
      pastDue: 1,
      dueSoon: 0,
      noDate: 1,
      reviewed30: 0,
    });
    expect((await as(tokens.b).get('analytics/review')).body).toEqual({
      files: 1,
      pastDue: 0,
      dueSoon: 0,
      noDate: 1,
      reviewed30: 0,
    });
  });

  it('complete says whether the rollup has reached the newest events', async () => {
    await stack.adminSql`delete from activity_cursor where workspace_id = ${ids.ws}`;
    expect((await as(tokens.a).get('analytics/overview')).body.complete).toBe(false);
    await stack.adminSql`
      insert into activity_cursor (workspace_id, last_seq, updated_at)
      select ${ids.ws}, max(seq), now() from audit_events where workspace_id = ${ids.ws}
      on conflict (workspace_id) do update set last_seq = excluded.last_seq`;
    expect((await as(tokens.a).get('analytics/overview')).body.complete).toBe(true);
  });

  it('a person who is not a member of a workspace gets what a workspace that does not exist gets', async () => {
    for (const path of [
      'analytics/overview',
      'analytics/files',
      `analytics/file?path=${q('notes/plan.md')}`,
      'analytics/review',
    ]) {
      const outside = await as(tokens.b, 'other').get(path);
      const missing = await as(tokens.b, 'no-such-workspace').get(path);
      expect(outside.status).toBe(404);
      expect([outside.status, outside.body]).toEqual([missing.status, missing.body]);
    }
  });
});
