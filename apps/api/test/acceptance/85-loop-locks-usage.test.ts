import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Web task 22: GET loop/locks and GET loop/usage answer a workspace admin. A member who is not an
// admin gets 403, like every admin route under loop/. A lock on a file the admin cannot read (a@test's
// private file) is not listed. A person outside the workspace gets what a missing workspace gets.
describe('85. the loop locks and the usage are an admin read', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let ws = '';
  let admin = { id: '', displayName: '' };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const other = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
      token: tokens.admin,
    });
    if (other.code !== 0) throw new Error(other.stderr);
    const [row] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    ws = row?.id;
    const [person] = await stack.adminSql`
      select id, display_name from principals where email = 'admin@test'`;
    admin = { id: person?.id, displayName: person?.display_name };
  });
  afterAll(() => stack?.stop());

  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);

  it('GET loop/locks lists what the admin locked, and not a lock on a file the admin cannot read', async () => {
    const locked = await as(tokens.admin).post('loop/locks', { path: 'clients/acme' });
    expect(locked.status).toBe(200);
    const mine = await as(tokens.a).put('files', {
      path: 'me/diary.md',
      body: 'Mine.',
      baseVersion: 0,
    });
    expect(mine.status).toBe(200);
    const [diary] = await stack.adminSql`
      select id from nodes where workspace_id = ${ws} and path = 'me/diary.md'`;
    await stack.adminSql`
      insert into loop_locks (workspace_id, node_id, locked_by) values (${ws}, ${diary?.id}, ${admin.id})`;

    const reply = await as(tokens.admin).get('loop/locks');
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      data: [{ path: 'clients/acme', lockedAt: locked.body.lockedAt, lockedBy: admin }],
    });
  });

  it('GET loop/usage sums the usage by UTC day and job', async () => {
    await stack.adminSql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                               output_tokens, cost_microusd)
      values (${ws}, 'extract', 'fake', 'fake-model', 4000, 0, 0, 15001)`;
    const reply = await as(tokens.admin).get('loop/usage?days=7');
    expect([reply.status, reply.body]).toEqual([
      200,
      {
        data: [
          {
            date: new Date().toISOString().slice(0, 10),
            jobKind: 'extract',
            pagesRead: 2,
            costCents: 2,
          },
        ],
      },
    ]);
  });

  it('a member who is not an admin gets 403 on both', async () => {
    for (const path of ['loop/locks', 'loop/usage?days=7']) {
      const reply = await as(tokens.b).get(path);
      expect([reply.status, reply.body?.error?.code]).toEqual([403, 'forbidden']);
    }
  });

  it('a person outside the workspace gets what a workspace that does not exist gets', async () => {
    for (const path of ['loop/locks', 'loop/usage?days=7']) {
      const outside = await as(tokens.a, 'other').get(path);
      const missing = await as(tokens.a, 'no-such-workspace').get(path);
      expect(outside.status).toBe(404);
      expect([outside.status, outside.body]).toEqual([missing.status, missing.body]);
    }
  });

  it('GET loop/usage refuses days outside 1 to 90 or not whole', async () => {
    for (const query of ['days=0', 'days=91', 'days=2.5']) {
      const reply = await as(tokens.admin).get(`loop/usage?${query}`);
      expect([reply.status, reply.body?.error?.code]).toEqual([400, 'invalid_request']);
    }
  });
});
