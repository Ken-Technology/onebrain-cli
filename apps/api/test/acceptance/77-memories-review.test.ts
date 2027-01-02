import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { axisVector, setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// Accept and reject (web 14) on a running stack: the probes of POST memories/{id}/accept and
// POST memories/{id}/reject (probed-elsewhere.ts). setupKenso: clients/acme is restricted and
// granted to acme-team, which holds a@test and not b@test.
describe('77. a person accepts or rejects a memory; nobody else learns it exists', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let aKey = '';
  let aId = '';
  let workspaceId = '';
  const ids = { accepted: '', rejected: '', mine: '' };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const save = async (body: Json) => {
      const reply = await rest(stack, a).post('memories', body);
      if (reply.status !== 201) {
        throw new Error(`remember: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
      return reply.body.id as string;
    };
    ids.accepted = await save({ text: 'Acme renews in April', folder: 'clients/acme' });
    ids.rejected = await save({ text: 'Acme wants a discount', folder: 'clients/acme' });
    ids.mine = await save({ text: 'I prefer short replies' });
    await stack.runJobs(); // the chunk jobs
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    // Each chunk gets a vector, so a forget has something to keep whatever the embedder did.
    for (const id of Object.values(ids)) {
      await setEmbedding(stack.adminSql, workspaceId, { kind: 'memory', id }, axisVector(7));
    }
    aId = (await rest(stack, a).get('/v1/me')).body.principal.id;
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) throw new Error(`agent: ${agent.status}`);
    const key = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${key.status}`);
    aKey = key.body.key;
  }, 120_000);
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  const same = (first: Reply, second: Reply, typed: [string, string]) =>
    expect(JSON.stringify(first.body).replaceAll(typed[0], '<id>')).toBe(
      JSON.stringify(second.body).replaceAll(typed[1], '<id>'),
    );
  const status = async (id: string) =>
    (await stack.adminSql`select status from memories where id = ${id}`)[0]?.status;

  it('b@test, who cannot read clients/acme, gets the 404 of a memory that does not exist', async () => {
    const random = randomUUID();
    for (const action of ['accept', 'reject']) {
      const body = action === 'reject' ? { reason: 'No' } : undefined;
      const hidden = await as(b).post(`memories/${ids.accepted}/${action}`, body);
      const missing = await as(b).post(`memories/${random}/${action}`, body);
      expect([hidden.status, missing.status]).toEqual([404, 404]);
      same(hidden, missing, [ids.accepted, random]);
    }
    expect(await status(ids.accepted)).toBe('unreviewed');
  });

  it("a@test's agent key is refused for any id, the same way", async () => {
    const random = randomUUID();
    for (const action of ['accept', 'reject']) {
      const body = action === 'reject' ? { reason: 'No' } : undefined;
      const there = await as(aKey).post(`memories/${ids.accepted}/${action}`, body);
      const nowhere = await as(aKey).post(`memories/${random}/${action}`, body);
      expect([there.status, nowhere.status]).toEqual([403, 403]);
      expect(there.body.error.code).toBe('forbidden');
      same(there, nowhere, [ids.accepted, random]);
    }
    expect(await status(ids.accepted)).toBe('unreviewed');
  });

  it('a@test accepts: who and when show on the memory; a second accept is refused', async () => {
    const accepted = await as(a).post(`memories/${ids.accepted}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      id: ids.accepted,
      status: 'accepted',
      decidedBy: { id: aId },
      decidedAt: expect.any(String),
    });
    expect((await as(a).get(`memories/${ids.accepted}`)).body).toMatchObject({
      status: 'accepted',
      decidedBy: { id: aId },
    });
    const again = await as(a).post(`memories/${ids.accepted}/accept`);
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('invalid_request');
  });

  it('a@test rejects with a reason: rejected, chunks dropped, the vector kept, both events recorded', async () => {
    const rejected = await as(a).post(`memories/${ids.rejected}/reject`, {
      reason: 'Acme never asked for one',
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({
      id: ids.rejected,
      status: 'rejected',
      validTo: expect.any(String),
      decidedBy: { id: aId },
    });
    await stack.runJobs(); // the chunk job forget queued
    expect(
      await stack.adminSql`select 1 from chunks where owner_kind = 'memory' and owner_id = ${ids.rejected}`,
    ).toHaveLength(0);
    expect(
      await stack.adminSql`select 1 from forgotten_memories where memory_id = ${ids.rejected}`,
    ).not.toHaveLength(0);
    for (const action of ['memory.forget', 'memory.reject']) {
      const events = await as(admin).get(`audit?action=${action}&limit=200`);
      expect(events.status).toBe(200);
      expect((events.body.data as Json[]).map((event) => event.resourceId)).toContain(ids.rejected);
    }
  });

  it('a@test rejects a private memory with no reason, and an accepted one', async () => {
    const mine = await as(a).post(`memories/${ids.mine}/reject`, {});
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ status: 'rejected', visibility: 'private' });
    const accepted = await as(a).post(`memories/${ids.accepted}/reject`, {});
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('rejected');
    const again = await as(a).post(`memories/${ids.accepted}/reject`, {});
    expect(again.status).toBe(400);
  });
});
