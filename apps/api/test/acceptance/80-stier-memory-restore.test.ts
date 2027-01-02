// S-tier acceptance, second half of step 3: a forgotten memory is restored with
// POST memories/{id}/restore. Task 35.
import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('POST memories/{id}/restore (acceptance step 3, second half)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    admin = tokens.admin;
    a = tokens.a;
    b = tokens.b;
  }, 120_000);
  afterAll(() => stack?.stop());

  it('POST memories/{id}/restore brings a forgotten memory back; $B, who cannot see clients/acme, gets 404; a second restore is 400', async () => {
    const saved = await rest(stack, a).post('memories', {
      text: 'Acme renews in March, with a 30-day notice.',
      folder: 'clients/acme',
    });
    expect(saved.status).toBe(201);
    const id = saved.body.id as string;
    await stack.runJobs();

    const forgot = await rest(stack, a).post(`memories/${id}/forget`, { reason: 'Wrong term' });
    expect(forgot.status).toBe(200);
    expect(forgot.body.memory).toMatchObject({ id, status: 'retired' });
    await stack.runJobs();

    const before = await rest(stack, a).post('search', { query: 'Acme renews in March' });
    expect(before.status).toBe(200);
    expect(JSON.stringify(before.body)).not.toContain(id);

    const hidden = await rest(stack, b).post(`memories/${id}/restore`, {});
    expect(hidden.status).toBe(404);

    const restored = await rest(stack, a).post(`memories/${id}/restore`, {});
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ id, status: 'unreviewed' });
    expect((await rest(stack, a).get(`memories/${id}`)).body).toMatchObject({
      id,
      status: 'unreviewed',
    });

    const again = await rest(stack, a).post(`memories/${id}/restore`, {});
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('invalid_request');

    await stack.runJobs(); // the restore queued the chunk job: the memory is searchable again
    const found = await rest(stack, a).post('search', { query: 'Acme renews in March' });
    expect(found.status).toBe(200);
    expect(JSON.stringify(found.body)).toContain(id);

    const events = await stack.adminSql`
      select detail from audit_events where action = 'memory.restore' and resource_id = ${id}`;
    expect(events.map((event) => event.detail)).toEqual([{ from: 'retired' }]);
  });

  describe('a key that may remember and not read (DEV-38377)', () => {
    const FOLDER = 'clients/acme';
    const SOURCE = { kind: 'agent_save', ref: 'the call with the client' };
    let agentId = '';
    /** A new key of a@test's agent with these scopes. */
    const keyWith = async (scopes: string[]): Promise<string> => {
      if (!agentId) {
        const agent = await rest(stack, a).post('agents', { name: 'saver', owner: 'a@test' });
        expect(agent.status, JSON.stringify(agent.body)).toBe(201);
        agentId = agent.body.id;
      }
      const given = await rest(stack, a).post(`agents/${agentId}/keys`, { scopes });
      expect(given.status, JSON.stringify(given.body)).toBe(201);
      return given.body.key;
    };
    /** The admin's memory in clients/acme, which a@test's agent may write and its key not read. */
    const adminSaved = async (text: string): Promise<Json> => {
      const saved = await rest(stack, admin).post('memories', {
        text,
        folder: FOLDER,
        source: SOURCE,
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      return saved.body;
    };
    /** Gives the memory the vector `words` embed to, as "the same fact in other words" would have. */
    const near = async (id: string, words: string) => {
      await stack.runJobs(); // the chunk job indexes it first
      const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
      await setEmbedding(
        stack.adminSql,
        workspace?.id,
        { kind: 'memory', id },
        fakeEmbedding(words),
      );
    };
    /** Nothing the admin stored: the words of `stored`, the source, the admin's name. */
    const nothingOf = (stored: Json, answer: Json) => {
      const said = JSON.stringify(answer);
      expect(said).not.toContain(stored.text);
      expect(said).not.toContain(SOURCE.ref);
      expect(said).not.toContain(stored.author.displayName);
    };
    const unread = (stored: Json) => ({
      id: stored.id,
      folder: FOLDER,
      source: null,
      author: { id: stored.author.id, displayName: 'unknown' },
    });
    const read = async (id: string) => (await rest(stack, admin).get(`memories/${id}`)).body;

    it('forgets, restores and saves a memory again through REST, and is answered none of its words', async () => {
      const stored = await adminSaved('Globex renews its contract every June.');
      const whole = { text: stored.text, source: SOURCE, author: stored.author };
      const { id } = stored;
      const key = rest(stack, await keyWith(['remember']));
      expect((await key.get(`memories/${id}`)).status).toBe(403);

      const forgot = await key.post(`memories/${id}/forget`, { reason: 'Out of date' });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      expect(forgot.body).toMatchObject({
        memory: { ...unread(stored), text: '', status: 'retired' },
        replacement: null,
      });
      nothingOf(stored, forgot.body);
      expect(await read(id)).toMatchObject({ ...whole, status: 'retired' });

      const restored = await key.post(`memories/${id}/restore`, {});
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect(restored.body).toMatchObject({ ...unread(stored), text: '', status: 'unreviewed' });
      nothingOf(stored, restored.body);
      expect(await read(id)).toMatchObject({ ...whole, status: 'unreviewed' });

      // The same fact in other words joins the memory, and the key gets its own words back.
      const other = "Globex's contract comes up for renewal each June.";
      await near(id, other);
      const joined = await key.post('memories', { text: other, folder: FOLDER });
      expect(joined.status, JSON.stringify(joined.body)).toBe(200);
      expect(joined.body).toMatchObject({ ...unread(stored), text: other, merged: true });
      nothingOf(stored, joined.body);

      // A key that may read gets the memory as it is stored, as before.
      const third = 'Each June the Globex contract is up for renewal.';
      await near(id, third);
      const reading = rest(stack, await keyWith(['read', 'remember']));
      const again = await reading.post('memories', { text: third, folder: FOLDER });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ id, ...whole, merged: true });
      const gone = await reading.post(`memories/${id}/forget`, { reason: 'Out of date' });
      expect(gone.body.memory).toMatchObject({ id, ...whole, status: 'retired' });
      const back = await reading.post(`memories/${id}/restore`, {});
      expect(back.body).toMatchObject({ id, ...whole, status: 'unreviewed' });
    });

    it("saves and corrects through MCP, and is answered no other memory's wording", async () => {
      const token = await keyWith(['remember']);
      /** One MCP tool call with the key: the JSON of its answer. */
      const tool = async (name: string, args: Json): Promise<Json> => {
        const response = await fetch(`${stack.url}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        const raw = await response.text();
        const message = JSON.parse(
          raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? ''),
        );
        return JSON.parse(message.result.content[0].text);
      };
      // MCP answers a text only where the stored one is not the one sent: a save that joined a
      // memory worded otherwise answered that wording.
      const stored = await adminSaved('Initech renews its contract every May.');
      const other = "Initech's contract comes up for renewal each May.";
      await near(stored.id, other);
      const saved = await tool('remember', { text: other, folder: FOLDER });
      expect(saved.data).toMatchObject([{ id: stored.id, merged: true }]);
      expect(saved.data[0]).not.toHaveProperty('text');
      nothingOf(stored, saved);

      // So did a correction that a memory already says in other words.
      const twin = await adminSaved('Initech pays yearly.');
      const correction = 'Initech is billed once a year.';
      await near(twin.id, correction);
      const corrected = await tool('forget', { id: stored.id, reason: 'Changed', correction });
      expect(corrected.data).toMatchObject([{ id: stored.id, status: 'retired' }, { id: twin.id }]);
      expect(corrected.data[1]).not.toHaveProperty('text');
      nothingOf(stored, corrected);
      nothingOf(twin, corrected);
      expect(await read(stored.id)).toMatchObject({ status: 'retired', text: stored.text });
    });
  });
});
