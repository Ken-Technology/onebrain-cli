// Web wiring, task 10: GET improvements by status list, path and folder, a page at a time, with
// proposedByKind and askedBy, and what a caller without access gets (a missing folder's reply).
// Then POST improvements/{id}/accept refuses the person who asked for the review (own_proposal).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const PLAN = 'notes/plan.md';
const ASKED = 'notes/asked.md';

describe('GET improvements: status list, path, folder, paging (web 10)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let agentKey = '';
  let overview = '';
  let plan = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    for (const path of [PLAN, ASKED]) {
      const write = await rest(stack, a).put('files', { path, body: 'The plan.', baseVersion: 0 });
      if (write.status !== 200) {
        throw new Error(`${path}: ${write.status} ${JSON.stringify(write.body)}`);
      }
    }
    // notes is a review folder, so a-claude, a@test's agent, proposes there.
    const pinned = await rest(stack, admin).patch('folders', {
      path: 'notes',
      writePolicy: 'review',
    });
    if (pinned.status !== 200) {
      throw new Error(`notes: ${pinned.status} ${JSON.stringify(pinned.body)}`);
    }
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) {
      throw new Error(`agent: ${agent.status} ${JSON.stringify(agent.body)}`);
    }
    const key = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${key.status} ${JSON.stringify(key.body)}`);
    agentKey = key.body.key;
    overview = await propose(OVERVIEW, '# Acme\nRenewal is in April.');
    plan = await propose(PLAN, 'The new plan.');
  });
  afterAll(() => stack?.stop());

  const propose = async (path: string, body: string) =>
    (await stack.propose(agentKey, { path, body, baseVersion: 1 })).id;
  const ids = async (token: string, query: string) => {
    const reply = await rest(stack, token).get(`improvements?${query}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return (reply.body.data as { id: string }[]).map((item) => item.id);
  };

  it('filters by folder, by path and by a list of statuses', async () => {
    expect(await ids(a, 'folder=clients')).toEqual([overview]);
    expect(await ids(a, `path=${PLAN}`)).toEqual([plan]);
    expect(await ids(a, 'status=pending,dismissed')).toEqual([plan, overview]);
  });

  it('shows with status=all a dismissed proposal the default list leaves out', async () => {
    const dismissed = await rest(stack, a).post(`improvements/${plan}/dismiss`, {});
    expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
    expect(await ids(a, `path=${PLAN}`)).toEqual([]);
    expect(await ids(a, `path=${PLAN}&status=all`)).toEqual([plan]);
    expect(await ids(a, `path=${PLAN}&status=dismissed`)).toEqual([plan]);
  });

  it('pages with a cursor to the same list', async () => {
    const whole = await ids(admin, 'status=all');
    expect(whole).toEqual([plan, overview]);
    const paged: string[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const reply = await rest(stack, admin).get(
        `improvements?status=all&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(reply.status).toBe(200);
      expect(reply.body.data.length).toBeLessThanOrEqual(1);
      paged.push(...reply.body.data.map((item: { id: string }) => item.id));
      if (reply.body.nextCursor === null) break;
      cursor = encodeURIComponent(reply.body.nextCursor);
    }
    expect(paged).toEqual(whole);
  });

  it("names an agent's proposal", async () => {
    const reply = await rest(stack, admin).get('improvements?status=all');
    expect(reply.body.data.map((item: { proposedByKind: string }) => item.proposedByKind)).toEqual([
      'agent',
      'agent',
    ]);
    expect(reply.body.data.map((item: { askedBy: unknown }) => item.askedBy)).toEqual([null, null]);
  });

  it("answers b's list of a hidden folder or file as a missing one's", async () => {
    const pairs = [
      ['folder=clients/acme', 'folder=clients/nothing'],
      [`path=${OVERVIEW}`, 'path=clients/acme/nothing.md'],
    ];
    for (const [hidden, missing] of pairs) {
      const one = await rest(stack, b).get(`improvements?status=all&${hidden}`);
      const two = await rest(stack, b).get(`improvements?status=all&${missing}`);
      expect(one.status).toBe(200);
      expect(one.body).toEqual({ data: [], nextCursor: null });
      expect(two.body).toEqual(one.body);
    }
  });

  it('refuses a status it does not know and a cursor that does not decode', async () => {
    const status = await rest(stack, a).get('improvements?status=open');
    expect(status.status).toBe(400);
    expect(status.body.error.code).toBe('invalid_request');
    const cursor = await rest(stack, a).get('improvements?status=all&cursor=nope');
    expect(cursor.status).toBe(400);
    expect(cursor.body.error.code).toBe('invalid_request');
    expect(cursor.body.error.message).toBe('cursor is not valid');
  });

  it('POST improvements/{id}/accept refuses the person who asked for the review', async () => {
    // What a person's "Ask to publish" leaves: they proposed it and asked for the review.
    const asked = await propose(ASKED, 'Please check this plan.');
    const [person] = await stack.adminSql<{ id: string; display_name: string }[]>`
      select id, display_name from principals where email = 'a@test' and kind = 'user'`;
    await stack.adminSql`
      update improvements set proposed_by = ${person?.id ?? ''}, asked_by = ${person?.id ?? ''}
      where id = ${asked}`;
    const [listed] = (await rest(stack, a).get(`improvements?path=${ASKED}`)).body.data;
    expect(listed).toMatchObject({
      id: asked,
      proposedByKind: 'user',
      askedBy: { id: person?.id, displayName: person?.display_name },
    });

    const refused = await rest(stack, a).post(`improvements/${asked}/accept`, {});
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'forbidden', reason: 'own_proposal' });
    expect((await rest(stack, a).get(`improvements/${asked}`)).body.status).toBe('pending');

    const accepted = await rest(stack, admin).post(`improvements/${asked}/accept`, {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.improvement.status).toBe('accepted');
  });
});
