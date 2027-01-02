import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Web task 21: GET loop/overview and GET loop/activity answer any member, and each count is of
// what that member may read. b@test is outside acme-team, so b@test reads nothing in the
// restricted folder clients/acme: what is added there moves a@test's numbers and never b@test's.
// A person who is not a member of a workspace gets what a workspace that does not exist gets.
describe('84. loop overview and activity count what the caller may read', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let ws = '';
  let acme = ''; // the folder clients/acme
  let overview = ''; // the file clients/acme/overview.md
  let aId = '';

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const other = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
      token: tokens.admin,
    });
    if (other.code !== 0) throw new Error(other.stderr);
    const rows = await stack.adminSql`
      select n.workspace_id, n.id, n.path from nodes n join workspaces w on w.id = n.workspace_id
       where w.slug = 'kenso' and n.path in ('clients/acme', 'clients/acme/overview.md')`;
    ws = rows[0]?.workspace_id;
    acme = rows.find((row) => row.path === 'clients/acme')?.id;
    overview = rows.find((row) => row.path === 'clients/acme/overview.md')?.id;
    const [person] = await stack.adminSql`select id from principals where email = 'a@test'`;
    aId = person?.id;
  });
  afterAll(() => stack?.stop());

  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);
  const read = async (token: string) => {
    const overviewReply = await as(token).get('loop/overview');
    const activityReply = await as(token).get('loop/activity?days=7&tz=UTC');
    expect([overviewReply.status, activityReply.status]).toEqual([200, 200]);
    return { overview: overviewReply.body, activity: activityReply.body };
  };
  const today = (reply: Json) => reply.activity.data.at(-1);

  it('GET loop/overview and GET loop/activity: any member reads both, with every field', async () => {
    const reply = await read(tokens.b);
    expect(reply.overview).toEqual({
      enabled: false,
      paused: null,
      pendingImprovements: expect.any(Number),
      acceptedThisWeek: expect.any(Number),
      memoriesThisWeek: expect.any(Number),
      lastRunAt: null,
      deferred: expect.any(Number),
      dropped: expect.any(Number),
      applied: expect.any(Number),
    });
    expect(reply.activity.data).toHaveLength(7);
    expect(today(reply)).toEqual({
      date: new Date().toISOString().slice(0, 10),
      sourcesRead: expect.any(Number),
      memories: expect.any(Number),
      proposed: expect.any(Number),
      accepted: expect.any(Number),
      dismissed: expect.any(Number),
    });
    // Seven days by default.
    expect((await as(tokens.b).get('loop/activity')).body.data).toHaveLength(7);
  });

  it("what is added in clients/acme moves a@test's counts and never b@test's", async () => {
    const before = { a: await read(tokens.a), b: await read(tokens.b) };
    await stack.adminSql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, status, proposed_by)
      values (${ws}, ${overview}, 1, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'), 'pending', ${aId})`;
    await stack.adminSql`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      values (${ws}, ${acme}, decode('00', 'hex'), ${aId}, gen_random_uuid()::text)`;
    const [source] = await stack.adminSql`
      insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
      values (${ws}, 'session', ${acme}, decode('00', 'hex'), gen_random_uuid()::text) returning id`;
    await stack.adminSql`
      insert into extractions (workspace_id, source_item_id, state) values (${ws}, ${source?.id}, 'done')`;
    const after = { a: await read(tokens.a), b: await read(tokens.b) };

    expect(after.b).toEqual(before.b);
    expect(after.a.overview).toEqual({
      ...before.a.overview,
      pendingImprovements: before.a.overview.pendingImprovements + 1,
      memoriesThisWeek: before.a.overview.memoriesThisWeek + 1,
    });
    expect(today(after.a)).toEqual({
      ...today(before.a),
      sourcesRead: today(before.a).sourcesRead + 1,
      memories: today(before.a).memories + 1,
      proposed: today(before.a).proposed + 1,
    });
  });

  it('a person outside the workspace gets what a workspace that does not exist gets', async () => {
    for (const path of ['loop/overview', 'loop/activity?days=7']) {
      const outside = await as(tokens.a, 'other').get(path);
      const missing = await as(tokens.a, 'no-such-workspace').get(path);
      expect(outside.status).toBe(404);
      expect([outside.status, outside.body]).toEqual([missing.status, missing.body]);
    }
  });

  it('a key limited to one folder gets 403 on both, and a key of the same agent with no limit reads both', async () => {
    const made = await as(tokens.a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const key = async (body: Json) => {
      const minted = await as(tokens.a).post(`agents/${made.body.id}/keys`, body);
      expect(minted.status).toBe(201);
      return minted.body.key as string; // minted at run time; never in a failure message
    };
    const clientsKey = await key({ pathPrefix: 'clients' });
    const wholeKey = await key({});
    for (const path of ['loop/overview', 'loop/activity?days=7']) {
      const limited = await as(clientsKey).get(path);
      expect([limited.status, limited.body?.error?.code]).toEqual([403, 'insufficient_scope']);
      expect((await as(wholeKey).get(path)).status).toBe(200);
    }
    // The key without a limit counts what its owner, a@test, may read.
    expect((await as(wholeKey).get('loop/overview')).body).toEqual(
      (await as(tokens.a).get('loop/overview')).body,
    );
  });

  it('GET loop/activity refuses days outside 1 to 90 and a time zone it does not know', async () => {
    // days=abc and a 65-character zone are refused by the schema, the rest by the domain: the
    // same status and code either way.
    for (const query of [
      'days=0',
      'days=91',
      'days=2.5',
      'days=abc',
      'days=7&tz=Mars%2FOlympus',
      'days=7&tz=%2B05%3A00',
      `days=7&tz=${'A'.repeat(65)}`,
    ]) {
      const reply = await as(tokens.b).get(`loop/activity?${query}`);
      expect([query, reply.status, reply.body?.error?.code]).toEqual([
        query,
        400,
        'invalid_request',
      ]);
    }
    expect((await as(tokens.b).get('loop/activity?days=90')).body.data).toHaveLength(90);
  });
});
