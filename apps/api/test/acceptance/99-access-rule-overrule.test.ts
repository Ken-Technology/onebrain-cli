// DEV-32618, on a running stack: a person decides about one memory with PUT memories/{id}/access, and
// GET memories/{id} says `access` to who may. The probe of PUT memories/{id}/access
// (probed-elsewhere.ts): anyone else gets the 404 of an id that does not exist, so nobody learns that a
// memory is there or that a rule hides it. What it does to a memory is in
// packages/domain/test/access-rules/overrule.test.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('99. a person overrules the model on one memory', () => {
  let stack: Stack;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  let finance = ''; // admits a@test
  let board = ''; // admits b@test

  const as = (who: string) => rest(stack, tokens[who] as string);
  const made = async (what: string, reply: Promise<Reply>, status = 201): Promise<Json> => {
    const { status: got, body } = await reply;
    if (got !== status) throw new Error(`${what}: ${got} ${JSON.stringify(body)}`);
    return body;
  };
  const access = (who: string, id: string, input: Json) =>
    as(who).put(`memories/${id}/access`, input);
  const memory = (who: string, id: string) => as(who).get(`memories/${id}`);
  const finds = async (who: string, id: string) => {
    const found = await made('search', as(who).post('search', { query: 'lease Berlin' }), 200);
    return JSON.stringify(found).includes(id);
  };

  beforeAll(async () => {
    stack = await startStack();
    Object.assign(tokens, await setupKenso(stack));
    const people = await made('members', as('admin').get('members'), 200);
    const idOf = (email: string) =>
      (people.data as Json[]).find((member) => member.email === email)?.principalId as string;
    const rule = async (sentence: string, email: string) => {
      const input = { sentence, principalIds: [idOf(email)], groupIds: [] };
      const { id } = await made('rule', as('admin').post('access-rules', input));
      // By hand: the route that switches a rule on comes with a later change.
      await stack.adminSql`
        update access_rules set state = 'active', activated_at = now() where id = ${id}`;
      return id as string;
    };
    finance = await rule('What the company pays for', 'a@test');
    board = await rule('What the board decides', 'b@test');
    for (const [name, owner] of [
      ['a-claude', 'a'],
      ['admin-claude', 'admin'],
    ] as const) {
      const agent = await made('agent', as(owner).post('agents', { name, owner: `${owner}@test` }));
      tokens[name] = (await made('key', as(owner).post(`agents/${agent.id}/keys`, {}))).key;
    }
    await made('folder', as('admin').post('folders', { path: 'office' }));
    const save = async (text: string, folder: string) =>
      (await made('memory', as('a').post('memories', { text, folder }))).id as string;
    ids.lease = await save('The lease of the Berlin office ends in June', 'office');
    ids.acme = await save('Acme pays by invoice', 'clients/acme');
    await stack.runJobs(); // the chunk jobs
  }, 120_000);
  afterAll(() => stack?.stop());

  it('PUT memories/{id}/access answers everyone else the 404 of an id that does not exist', async () => {
    const id = ids.lease as string;
    const probe = async (who: string, there: string) => {
      for (const input of [{ open: true }, { ruleIds: [] }, { ruleIds: [finance] }]) {
        const missing = randomUUID();
        const hidden = await access(who, there, input);
        const none = await access(who, missing, input);
        expect([who, hidden.status, none.status]).toEqual([who, 404, 404]);
        expect(JSON.stringify(hidden.body).replaceAll(there, '<id>')).toBe(
          JSON.stringify(none.body).replaceAll(missing, '<id>'),
        );
      }
    };
    // It waits for its check, so nobody but a@test sees it, and the agent acts for a@test.
    for (const who of ['b', 'admin', 'a-claude', 'admin-claude']) await probe(who, id);
    for (const who of ['b', 'a-claude']) await probe(who, ids.acme as string);
    expect((await memory('a', id)).body.access).toEqual({ state: 'pending', ruleIds: [] });

    // Open to everyone, it is still a@test's and an admin's alone to decide about.
    expect((await access('a', id, { open: true })).status).toBe(204);
    for (const who of ['b', 'a-claude', 'admin-claude']) {
      const seen = await memory(who, id);
      expect([who, seen.status, 'access' in seen.body]).toEqual([who, 200, false]);
      await probe(who, id);
    }
    for (const who of ['a', 'admin']) {
      expect((await memory(who, id)).body.access).toEqual({ state: 'overruled', ruleIds: [] });
    }
  }, 60_000);

  it('gives the person an admin picked for a team agent the same right, until the admin takes them off', async () => {
    const bot = await made('agent', as('admin').post('agents', { name: 'office-bot' }));
    tokens.bot = (await made('key', as('admin').post(`agents/${bot.id}/keys`, {}))).key;
    const grant = { path: 'office', principal: 'office-bot', role: 'edit' };
    await made('grant', as('admin').put('grants', grant), 200);
    const saved = async (text: string) =>
      (await made('memory', as('bot').post('memories', { text, folder: 'office' }))).id as string;
    const [opened, ruled, waits] = [
      await saved('The office is cleaned on Fridays'),
      await saved('The office key is with the porter'),
      await saved('The office alarm was changed'),
    ];
    // An admin picks the person on the admin page: no route does.
    const pick = (email: string | null) => stack.adminSql`
      update principals set person_principal_id =
             (select id from principals where kind = 'user' and email = ${email})
       where id = ${bot.id as string}`;
    const refused = async (who: string, id: string) => {
      const missing = randomUUID();
      const hidden = await access(who, id, { open: true });
      const none = await access(who, missing, { open: true });
      expect([who, hidden.status, none.status]).toEqual([who, 404, 404]);
      expect(JSON.stringify(hidden.body).replaceAll(id, '<id>')).toBe(
        JSON.stringify(none.body).replaceAll(missing, '<id>'),
      );
    };
    for (const who of ['a', 'b', 'admin', 'bot']) await refused(who, opened);

    await pick('a@test');
    expect((await memory('a', opened)).body.access).toEqual({ state: 'pending', ruleIds: [] });
    expect((await access('a', opened, { open: true })).status).toBe(204);
    expect((await access('a', ruled, { ruleIds: [board] })).status).toBe(400); // not hers to pass
    expect((await access('a', ruled, { ruleIds: [finance] })).status).toBe(204);
    expect((await memory('b', opened)).status).toBe(200);
    expect((await memory('b', ruled)).status).toBe(404);
    for (const who of ['b', 'bot', 'a-claude', 'admin-claude']) await refused(who, opened);

    await pick(null);
    for (const id of [opened, ruled, waits]) await refused('a', id);
    expect('access' in (await memory('a', opened)).body).toBe(false);
    expect((await memory('b', opened)).status).toBe(200); // what a@test decided stays
    expect((await memory('b', ruled)).status).toBe(404);
    const events = await made(
      'audit',
      as('admin').get('audit?action=memory.access&limit=200'),
      200,
    );
    const about = (events.data as Json[]).filter((event) => event.resourceId === opened);
    const [a] = await stack.adminSql`
      select id from principals where kind = 'user' and email = 'a@test'`;
    expect(about.map((event) => (event.actor as Json).id)).toEqual([a?.id]);
  }, 60_000);

  it('opens a memory and hides it again, in search too', async () => {
    const id = ids.lease as string;
    expect((await access('a', id, { open: true })).status).toBe(204);
    expect(await Promise.all(['a', 'b', 'admin'].map((who) => finds(who, id)))).toEqual([
      true,
      true,
      true,
    ]);
    const hidden = await access('a', id, { ruleIds: [finance] });
    expect([hidden.status, hidden.body]).toEqual([204, null]);
    expect(await Promise.all(['a', 'b', 'admin'].map((who) => finds(who, id)))).toEqual([
      true,
      false,
      false,
    ]);
    expect((await memory('b', id)).status).toBe(404);
    expect((await memory('a', id)).body.access).toEqual({
      state: 'overruled',
      ruleIds: [finance],
    });
  }, 60_000);

  it('takes an open copy of what a@test puts under a rule back to who said it, and says nothing', async () => {
    const text = 'The lease of the Paris office ends in May';
    const save = async (who: string) =>
      (await made('memory', as(who).post('memories', { text, folder: 'office' }))).id as string;
    const mine = await save('a');
    const copy = await save('b');
    expect(copy).not.toBe(mine);
    // Open as the check leaves one that no rule covers: no row says that a person decided.
    expect((await access('b', copy, { open: true })).status).toBe(204);
    await stack.adminSql`delete from memory_access where memory_id = ${copy}`;
    expect((await memory('admin', copy)).status).toBe(200);

    const put = await access('a', mine, { ruleIds: [finance] });
    expect([put.status, put.body]).toEqual([204, null]);
    for (const who of ['a', 'admin']) expect((await memory(who, copy)).status).toBe(404);
    expect((await memory('b', copy)).body.access).toEqual({ state: 'pending', ruleIds: [] });
    const seen = await made('audit', as('admin').get('audit?limit=200'), 200);
    const about = (seen.data as Json[]).filter((event) => event.resourceId === mine);
    expect(about.length).toBeGreaterThan(0);
    expect(JSON.stringify(about)).not.toContain(copy);
  }, 60_000);

  it('answers a rule a@test does not pass as one that does not exist', async () => {
    const id = ids.lease as string;
    const missing = randomUUID();
    const there = await access('a', id, { ruleIds: [board] });
    const none = await access('a', id, { ruleIds: [missing] });
    expect([there.status, none.status]).toEqual([400, 400]);
    expect(JSON.stringify(there.body).replaceAll(board, '<id>')).toBe(
      JSON.stringify(none.body).replaceAll(missing, '<id>'),
    );
    expect((await access('a', id, { open: false })).status).toBe(400);
  });

  it('lets an admin put it where the admin no longer sees it, and records each decision', async () => {
    const id = ids.lease as string;
    expect((await access('a', id, { open: true })).status).toBe(204);
    expect((await access('admin', id, { ruleIds: [board] })).status).toBe(204);
    expect((await memory('admin', id)).status).toBe(404);
    expect((await access('admin', id, { open: true })).status).toBe(404);
    expect((await memory('b', id)).status).toBe(200);
    const events = await made(
      'audit',
      as('admin').get('audit?action=memory.access&limit=200'),
      200,
    );
    const [last] = (events.data as Json[]).filter((event) => event.resourceId === id);
    expect(last).toMatchObject({ detail: { state: 'overruled', ruleIds: [board] } });
    expect(JSON.stringify(events)).not.toContain('Berlin');
  });
});
