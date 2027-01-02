// Loop acceptance step 31 (docs/prompts/loop/spec.md): a stored change of the loop shows the quotes
// beside each edit. The loop makes none any more (DEV-32643), so each case starts from a stored
// one. In process on a dev machine, against the built image in CI.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
// a@test's own private file: a private memory changes only its owner's files (S-tier D4).
const CONTACTS = 'me/contacts.md';
const SESSION = [
  'user: Notes from the Acme call.',
  'user: Their CFO said the renewal moves from March to April.',
  'user: Acme confirmed the April renewal in writing today.',
  'user: The signed contract now renews every April.',
].join('\n');
const ITEMS = [
  {
    text: 'Acme: the renewal moves from March to April, said their CFO.',
    quote: 'Their CFO said the renewal moves from March to April.',
    kind: 'fact',
  },
  {
    text: 'Acme confirmed the April renewal in writing.',
    quote: 'Acme confirmed the April renewal in writing today.',
    kind: 'fact',
  },
  {
    text: 'The signed Acme contract renews every April.',
    quote: 'The signed contract now renews every April.',
    kind: 'fact',
  },
];
const PRIVATE_SESSION = [
  'user: Notes from my own call with Acme, for me only.',
  'user: Their new contact for renewals is Dana.',
  'user: Dana takes over from Sam next month.',
  'user: Sam leaves Acme at the end of the month.',
].join('\n');
const PRIVATE_ITEMS = [
  {
    text: 'Dana is the new contact for renewals at Acme.',
    quote: 'Their new contact for renewals is Dana.',
    kind: 'fact',
  },
  {
    text: 'Dana takes over from Sam at Acme next month.',
    quote: 'Dana takes over from Sam next month.',
    kind: 'fact',
  },
  {
    text: 'Sam leaves Acme at the end of the month.',
    quote: 'Sam leaves Acme at the end of the month.',
    kind: 'fact',
  },
];
describe('the quote beside the change (loop step 31)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  const as = (token: string) => rest(stack, token);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    if (on.code !== 0) throw new Error(on.stderr);
  }, 120_000);
  afterAll(() => stack?.stop());

  /** Posts a session, lets the loop extract it, and answers the source id and its three memories. */
  const learn = async (
    session: string,
    items: Json[],
    options: { folder?: string; private?: boolean },
  ) => {
    await stack.model.script([{ answer: { items } }]);
    const posted = await postSession(stack, a, session, options);
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    await stack.tick();
    const rows =
      await stack.adminSql`select id from memories where source_item_id = ${posted.body.id}`;
    const ids = rows.map((row) => row.id as string);
    expect(ids).toHaveLength(3);
    return { sourceId: posted.body.id as string, ids };
  };
  it('31. quote beside the change: each edit comes with a passage of the session', async () => {
    const { sourceId, ids } = await learn(SESSION, ITEMS, { folder: 'clients/acme' });
    const id = await stack.loopChange({
      path: OVERVIEW,
      find: 'Renewal is in March.',
      with: 'Renewal is in April.',
      memoryIds: ids,
      applied: true,
    });
    const read = await as(a).get(`improvements/${id}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      status: 'accepted',
      newBody: '# Acme\nRenewal is in April.',
    });
    expect((await as(a).get(`files?path=${encodeURIComponent(OVERVIEW)}`)).body).toMatchObject({
      version: 2,
      author: { displayName: 'one-brain' },
      body: '# Acme\nRenewal is in April.',
    });

    const edits = read.body.edits as Json[];
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({
      op: 'replace',
      find: 'Renewal is in March.',
      with: 'Renewal is in April.',
    });
    for (const edit of edits) {
      expect(edit.quotes.length).toBeGreaterThanOrEqual(1);
      for (const quote of edit.quotes) {
        expect(SESSION).toContain(quote.quote); // a passage of a session
        expect(quote.quote.length).toBeGreaterThanOrEqual(12);
        expect(quote).toMatchObject({ sourceId, sourceKind: 'session' });
        expect(ids).toContain(quote.memoryId);
      }
      expect(edit).not.toHaveProperty('memories');
    }
    expect(edits[0].quotes.map((quote: Json) => quote.memoryId).sort()).toEqual([...ids].sort());

    // The list does not carry the edits.
    const listed = (await as(a).get('improvements?status=accepted')).body.data as Json[];
    expect(listed.map((item) => item.id)).toEqual([id]);
    expect(listed[0]).not.toHaveProperty('edits');

    // b@test cannot read clients/acme: no change, no edit, no quote.
    expect((await as(b).get(`improvements/${id}`)).status).toBe(404);
  });

  it("a private change to its owner's own file shows the owner the quotes, and nobody else anything (S-tier D4)", async () => {
    const made = await as(a).put('files', {
      path: CONTACTS,
      body: '# Contacts\nThe renewals contact is Sam.',
      baseVersion: 0,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    await stack.runJobs();
    const { ids } = await learn(PRIVATE_SESSION, PRIVATE_ITEMS, { private: true });
    const id = await stack.loopChange({
      path: CONTACTS,
      find: 'The renewals contact is Sam.',
      with: 'The renewals contact is Dana.',
      memoryIds: ids,
      privateTo: (await stack.adminSql`select id from principals where email = 'a@test'`)[0]?.id,
      applied: true,
    });

    // The owner reads the edit with the quotes of their own memories.
    const own = await as(a).get(`improvements/${id}`);
    expect(own.status).toBe(200);
    expect(own.body.edits).toHaveLength(1);
    expect(own.body.edits[0].quotes.length).toBeGreaterThanOrEqual(1);
    for (const quote of own.body.edits[0].quotes) expect(PRIVATE_SESSION).toContain(quote.quote);

    // Nobody else reads the change, its file or the memories.
    for (const token of [admin, b]) {
      expect((await as(token).get(`improvements/${id}`)).status).toBe(404);
      for (const memoryId of ids) {
        expect((await as(token).get(`memories/${memoryId}`)).status).toBe(404);
      }
    }
  });
});
