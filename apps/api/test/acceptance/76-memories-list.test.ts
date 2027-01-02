import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// GET memories (web 13) on a running stack. setupKenso: clients/acme is restricted and granted to
// acme-team, which holds a@test and not b@test. Each text holds a marker made at run time.
/** zz, a label and 12 random lowercase letters, as the leak pack makes them: redaction leaves them alone. */
const marker = (label: string) =>
  `zz${label}${Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')}`;
const M = {
  shared: marker('acmememory'),
  private: marker('privmemory'),
  open: marker('openmemory'),
};

describe('76. GET memories lists what the caller may read, and nothing it may not', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let bId = '';
  const ids = { shared: '', private: '', open: '' };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const folder = await rest(stack, admin).post('folders', { path: 'notes' });
    if (folder.status !== 201) {
      throw new Error(`folder: ${folder.status} ${JSON.stringify(folder.body)}`);
    }
    const save = async (token: string, body: Json) => {
      const reply = await rest(stack, token).post('memories', body);
      if (reply.status !== 201) {
        throw new Error(`remember: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
      return reply.body.id as string;
    };
    ids.shared = await save(a, { text: `Acme ${M.shared}`, folder: 'clients/acme' });
    ids.private = await save(a, { text: `Mine ${M.private}` });
    ids.open = await save(b, { text: `Notes ${M.open}`, folder: 'notes' });
    bId = (await rest(stack, b).get('/v1/me')).body.principal.id;
  }, 120_000);
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  const idsOf = (reply: Reply) => (reply.body.data as Json[]).map((memory) => memory.id as string);

  it('a@test lists the acme memory and their private one, newest first; b@test sees neither', async () => {
    const mine = await as(a).get('memories');
    expect(mine.status).toBe(200);
    expect(idsOf(mine)).toEqual([ids.open, ids.private, ids.shared]);
    expect(mine.body.nextCursor).toBeNull();
    const theirs = await as(b).get('memories');
    expect(theirs.status).toBe(200);
    expect(idsOf(theirs)).toEqual([ids.open]);
    expect(JSON.stringify(theirs.body)).not.toContain(M.shared);
    expect(JSON.stringify(theirs.body)).not.toContain(M.private);
  });

  it('limit=1 walks every row once, by nextCursor', async () => {
    const seen: string[] = [];
    let path = 'memories?limit=1';
    for (let pages = 0; pages < 5; pages++) {
      const page = await as(a).get(path);
      expect(page.status).toBe(200);
      seen.push(...idsOf(page));
      if (page.body.nextCursor === null) break;
      path = `memories?limit=1&cursor=${encodeURIComponent(page.body.nextCursor)}`;
    }
    expect(seen).toEqual([ids.open, ids.private, ids.shared]);
  });

  it('a folder b@test cannot read answers exactly as a folder that does not exist', async () => {
    const hidden = await as(b).get('memories?folder=clients/acme');
    const missing = await as(b).get('memories?folder=clients/nothing');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(JSON.stringify(hidden.body).replaceAll('clients/acme', '<typed>')).toBe(
      JSON.stringify(missing.body).replaceAll('clients/nothing', '<typed>'),
    );
  });

  it('filters by status, author and kind, and refuses a cursor it did not make', async () => {
    const forgot = await as(a).post(`memories/${ids.private}/forget`, { reason: 'Not true' });
    expect(forgot.status).toBe(200);
    expect(idsOf(await as(a).get('memories'))).toEqual([ids.open, ids.shared]);
    expect(idsOf(await as(a).get('memories?status=retired'))).toEqual([ids.private]);
    expect(idsOf(await as(a).get(`memories?author=${bId}`))).toEqual([ids.open]);
    // Saved with no kind, the live two count as facts, as search counts them (D13 stores null).
    expect(idsOf(await as(a).get('memories?kind=fact'))).toEqual([ids.open, ids.shared]);
    // opinion is a kind since the S-tier contract: asked for, it answers, with nothing to list.
    const opinions = await as(a).get('memories?kind=opinion');
    expect(opinions.status).toBe(200);
    expect(idsOf(opinions)).toEqual([]);
    // By the reference of its source, as the answer gives it.
    const ref = 'claude-code:s1#part-2';
    const saved = await as(b).post('memories', {
      text: `Taught ${marker('sourced')}`,
      folder: 'notes',
      source: { kind: 'import', ref },
    });
    expect(saved.status).toBe(201);
    for (const source of [ref, 'claude-code:s1']) {
      const found = await as(a).get(`memories?source=${encodeURIComponent(source)}`);
      expect(idsOf(found)).toEqual([saved.body.id]);
      expect((found.body.data as Json[])[0]?.source.ref).toBe(ref);
    }
    expect(idsOf(await as(a).get('memories?source=claude-code:s'))).toEqual([]);
    const bad = await as(a).get('memories?cursor=nope');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({
      code: 'invalid_request',
      message: 'cursor is not valid',
    });
    // The schema refuses an unknown status or kind before the domain: status and code only.
    for (const path of ['memories?status=deleted', 'memories?kind=rumor']) {
      const refused = await as(a).get(path);
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('invalid_request');
    }
  });

  it('the audit event counts what the caller saw and holds no text', async () => {
    await as(b).get('memories');
    const events = await as(admin).get('audit?action=memory.list&limit=200');
    expect(events.status).toBe(200);
    const byB = (events.body.data as Json[]).filter((event) => event.actor.id === bId);
    expect(byB.length).toBeGreaterThan(0);
    expect(byB[0].detail.count).toBe(2); // the open one and the one with a source
    expect(JSON.stringify(events.body)).not.toContain(M.shared);
    expect(JSON.stringify(events.body)).not.toContain(M.open);
  });
});
