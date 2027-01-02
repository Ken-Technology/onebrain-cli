import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  type Reply,
  rest,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

// GET sources and GET sources/{id} (web 15) on a running stack. setupKenso: clients/acme is restricted
// and granted to acme-team, which holds a@test and not b@test.
/** zz, a label and 12 random lowercase letters, as the leak pack makes them: redaction leaves them alone. */
const marker = (label: string) =>
  `zz${label}${Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')}`;
const M = { start: marker('acmestart'), late: marker('acmelate'), private: marker('privsession') };
const filler = (length: number) => 'call notes '.repeat(Math.ceil(length / 11)).slice(0, length);
// M.start at 0, M.late at 2,500: past the excerpt.
const LONG = `${M.start} ${filler(2500 - M.start.length - 1)}${M.late} ${filler(400)}`;

describe('78. GET sources shows what the caller may read, and 2,000 characters of it at most', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let aId = '';
  const ids = { acme: '', private: '', notes: '' };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const posted = (reply: Reply) => {
      if (reply.status !== 201) {
        throw new Error(`source: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
      return reply.body.id as string;
    };
    ids.acme = posted(await postSession(stack, a, LONG, { folder: 'clients/acme' }));
    ids.private = posted(await postSession(stack, a, `Mine ${M.private}`, { private: true }));
    const folder = await rest(stack, admin).post('folders', { path: 'notes' });
    if (folder.status !== 201) throw new Error(`folder: ${folder.status}`);
    ids.notes = posted(
      await postSession(stack, b, 'Standup moved to ten.', { folder: 'notes', kind: 'upload' }),
    );
    aId = (await rest(stack, a).get('/v1/me')).body.principal.id;
  }, 120_000);
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  const idsOf = (reply: Reply) => (reply.body.data as Json[]).map((source) => source.id as string);

  it('each caller lists what they may read, newest first, with no content', async () => {
    const mine = await as(a).get('sources');
    expect(mine.status).toBe(200);
    expect(idsOf(mine)).toEqual([ids.notes, ids.private, ids.acme]);
    expect(JSON.stringify(mine.body)).not.toContain(M.start);
    const theirs = await as(b).get('sources');
    expect(theirs.status).toBe(200);
    expect(idsOf(theirs)).toEqual([ids.notes]);
  });

  it('GET sources/{id} answers 2,000 characters and says the rest was cut', async () => {
    const source = await as(a).get(`sources/${ids.acme}`);
    expect(source.status).toBe(200);
    expect(source.body).toMatchObject({
      id: ids.acme,
      kind: 'session',
      folder: 'clients/acme',
      truncated: true,
      summary: null,
      contentRemovedAt: null,
    });
    expect(source.body.excerpt).toHaveLength(2000);
    expect(source.body.excerpt).toContain(M.start);
    expect(JSON.stringify(source.body)).not.toContain(M.late);
  });

  it('b@test gets the 404 of a missing source, by id and by folder', async () => {
    const random = randomUUID();
    const missing = await as(b).get(`sources/${random}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatchObject({ code: 'not_found', message: 'No such source' });
    for (const id of [ids.acme, ids.private]) {
      const hidden = await as(b).get(`sources/${id}`);
      expect(hidden.status).toBe(404);
      expect(JSON.stringify(hidden.body).replaceAll(id, '<id>')).toBe(
        JSON.stringify(missing.body).replaceAll(random, '<id>'),
      );
      expect(JSON.stringify(hidden.body)).not.toContain(M.start);
    }
    const hiddenFolder = await as(b).get('sources?folder=clients/acme');
    const missingFolder = await as(b).get('sources?folder=clients/nothing');
    expect([hiddenFolder.status, missingFolder.status]).toEqual([404, 404]);
    expect(JSON.stringify(hiddenFolder.body).replaceAll('clients/acme', '<typed>')).toBe(
      JSON.stringify(missingFolder.body).replaceAll('clients/nothing', '<typed>'),
    );
  });

  it('filters by kind, pages by cursor, and refuses a kind or a cursor it did not make', async () => {
    expect(idsOf(await as(a).get('sources?kind=upload'))).toEqual([ids.notes]);
    const seen: string[] = [];
    let path = 'sources?limit=1';
    for (let pages = 0; pages < 5; pages++) {
      const page = await as(a).get(path);
      expect(page.status).toBe(200);
      seen.push(...idsOf(page));
      if (page.body.nextCursor === null) break;
      path = `sources?limit=1&cursor=${encodeURIComponent(page.body.nextCursor)}`;
    }
    expect(seen).toEqual([ids.notes, ids.private, ids.acme]);
    const badCursor = await as(a).get('sources?cursor=nope');
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error).toMatchObject({
      code: 'invalid_request',
      message: 'cursor is not valid',
    });
    // The schema refuses an unknown kind before the domain runs: status and code, not the message.
    const badKind = await as(a).get('sources?kind=nope');
    expect(badKind.status).toBe(400);
    expect(badKind.body.error.code).toBe('invalid_request');
  });

  it('the read is audited with the kind and no content', async () => {
    const events = await as(admin).get('audit?action=source.read&limit=200');
    expect(events.status).toBe(200);
    const read = (events.body.data as Json[]).find(
      (event) => event.actor.id === aId && event.resourceId === ids.acme,
    );
    expect(read?.detail).toEqual({ kind: 'session' });
    expect(JSON.stringify(events.body)).not.toContain(M.start);
  });
});
