// Loop acceptance steps 5 and 23: what the loop reads in a private
// session is its owner's alone. In process on a dev machine, against the built image in CI.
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
const SESSION = [
  'user: Notes from my call with Acme today, for me only.',
  'user: Their CFO said the renewal moves from March to April.',
  'user: Acme wants the invoice sent to the finance inbox.',
  'user: Their new contact for renewals is Dana.',
].join('\n');
const ITEMS = [
  {
    text: 'Acme: the renewal moves from March to April, said their CFO.',
    quote: 'Their CFO said the renewal moves from March to April.',
    kind: 'fact',
  },
  {
    text: 'Acme wants its invoice sent to the finance inbox.',
    quote: 'Acme wants the invoice sent to the finance inbox.',
    kind: 'preference',
  },
  {
    text: 'Dana is the new contact for renewals at Acme.',
    quote: 'Their new contact for renewals is Dana.',
    kind: 'fact',
  },
];
const STATUSES = ['pending', 'deferred', 'accepted', 'dismissed', 'superseded'];

describe('private memories (loop steps 5 and 23)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let aId = '';
  let privateIds: string[] = [];
  const as = (token: string) => rest(stack, token);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
    await stack.runJobs();
    aId = (await stack.adminSql`select id from principals where email = 'a@test'`)[0]?.id as string;
  });
  afterAll(() => stack?.stop());

  /** Every memory id cited by an improvement the token's owner can see, in any status. */
  const citedFor = async (token: string) => {
    const refs: string[] = [];
    for (const status of STATUSES) {
      const listed = await as(token).get(`improvements?status=${status}`);
      expect(listed.status).toBe(200);
      for (const item of listed.body.data as Json[]) {
        refs.push(...item.citations.map((c: Json) => c.ref));
      }
    }
    return refs;
  };
  const noneVisibleToOthers = async () => {
    for (const token of [admin, b]) {
      expect((await citedFor(token)).filter((ref) => privateIds.includes(ref))).toEqual([]);
    }
  };

  it('5 and 23. private stays private, and changes no shared file', async () => {
    await stack.model.script([{ answer: { items: ITEMS } }]);
    const posted = await postSession(stack, a, SESSION, { private: true });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    await stack.tick();

    const rows = await stack.adminSql`
      select id from memories where owner_principal_id = ${aId} and folder_node_id is null order by created_at, id`;
    privateIds = rows.map((row) => row.id as string);
    expect(privateIds).toHaveLength(3);
    for (const id of privateIds) {
      expect((await as(a).get(`memories/${id}`)).status).toBe(200);
      expect((await as(admin).get(`memories/${id}`)).status).toBe(404);
      expect((await as(b).get(`memories/${id}`)).status).toBe(404);
    }
    // No improvement cites them, and the shared file on the same subject is as it was.
    await noneVisibleToOthers();
    expect(await citedFor(a)).toEqual([]);
    expect((await as(a).get(`files?path=${encodeURIComponent(OVERVIEW)}`)).body).toMatchObject({
      version: 1,
      body: '# Acme\nRenewal is in March.',
    });
  });
});
