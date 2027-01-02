// S-tier task 71: in a folder an admin set to review, an agent's write is refused, and a proposal
// stored before that waits for a reviewer. In process on a dev machine, against the built image in
// CI.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const q = (path: string) => encodeURIComponent(path);
const TERMS = 'clients/acme/terms.md';

describe('review folders (S-tier task 71)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let agentKey = '';
  const as = (token: string) => rest(stack, token);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack)); // clients/acme is pinned to review there
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) throw new Error(JSON.stringify(agent.body));
    const key = await as(a).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${key.status}`);
    agentKey = key.body.key as string; // minted at run time; never in a failure message
    const on = await as(admin).put('loop/settings', {
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    if (on.status !== 200) throw new Error(JSON.stringify(on.body));
    await stack.runJobs();
  }, 120_000);
  afterAll(() => stack?.stop());

  const pending = async () => (await as(a).get('improvements?status=pending')).body.data as Json[];

  it("an agent's write in a review folder is refused, and a proposal stored before that still waits for a reviewer after a tick", async () => {
    const body = '# Terms\nInvoices are due in 30 days.';
    const wrote = await as(a).put('files', { path: TERMS, body, baseVersion: 0 });
    expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
    await stack.runJobs();

    const change = {
      path: TERMS,
      body: '# Terms\nInvoices are due in 14 days.',
      baseVersion: 1,
    };
    const refused = await as(agentKey).put('files', change);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(await pending()).toEqual([]);
    const { id, status } = await stack.propose(agentKey, change);
    expect(status).toBe('pending');

    await stack.tick();

    expect((await pending()).map((item) => item.id)).toEqual([id]);
    expect((await as(a).get(`improvements/${id}`)).body.status).toBe('pending');
    expect((await as(a).get(`files?path=${q(TERMS)}`)).body).toMatchObject({ version: 1, body });
  });
});
