// sql/445-talks-need-nobody.sql: the talks a server of before marked as needing a person are settled, once,
// and every row that says so for a reader with them.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Db } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const SETTLE = readFileSync(new URL('../sql/445-talks-need-nobody.sql', import.meta.url), 'utf8');

let database: TestDatabase;
let admin: Db;
let workspace: string;
let person: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const alice = await seed(admin, 'a');
  workspace = alice.workspaceId;
  person = alice.principalId;
});
afterAll(async () => {
  await database.drop();
});

/** A talk of one message in one job, marked as a server of before marked it. */
const marked = async (why: string, asked: boolean): Promise<string> => {
  const id = randomUUID();
  const job = randomUUID();
  await admin.$client`
    insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, messages, state,
                             needs_person_id, needs_why, question_enc, options_enc, asked_at)
    values (${id}, ${workspace}, ${workspace}, false, ${[job]}, ${[person]}, 1, 'needs', ${person}, ${why},
            '\\x00', '\\x00', case when ${asked}::boolean then now() end)`;
  return id;
};
const talk = async (id: string) => {
  const [row] = await admin.$client`
    select state, needs_why as why, needs_person_id as person, question_enc as question,
           options_enc as options, unsummarized
      from agent_talks where id = ${id}`;
  return { ...row };
};
const rows = async (id: string) => [
  ...(await admin.$client`
    select needs_person_id as person, seen_state as seen from agent_talk_jobs where talk_id = ${id}`),
];

it('settles each as the job of every minute did, and a second run changes nothing', async () => {
  const asked = await marked('unanswered', true);
  const over = await marked('disagreement', false);
  const claimed = await marked('approval', false);
  // A reader who may not read the newest message keeps what they last saw.
  await admin.$client`update agent_talk_jobs set seen_state = 'needs' where talk_id = ${over}`;

  await admin.$client.unsafe(SETTLE);

  const settled = { person: null, question: null, options: null };
  expect(await talk(asked)).toEqual({ ...settled, state: 'open', why: null, unsummarized: 1 });
  expect(await talk(over)).toEqual({ ...settled, state: 'settled', why: null, unsummarized: 0 });
  expect(await talk(claimed)).toEqual({
    ...settled,
    state: 'settled',
    why: 'approval',
    unsummarized: 0,
  });
  for (const id of [asked, over, claimed]) {
    const found = await rows(id);
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((row) => row.person !== null || row.seen === 'needs')).toEqual([]);
  }

  const before = [await talk(asked), await talk(over), await rows(over)];
  await admin.$client.unsafe(SETTLE);
  expect([await talk(asked), await talk(over), await rows(over)]).toEqual(before);
});

it("moves a reader's row that the talk's own change did not, and gives it a time they may know", async () => {
  // The first statement leaves both talks alone, as a server of before left their rows.
  const read = await marked('unanswered', true);
  const unread = await marked('unanswered', true);
  for (const id of [read, unread]) {
    await admin.$client`update agent_talks set state = 'open', state_at = now() where id = ${id}`;
  }
  const stale = '2026-01-01T00:00:00.000Z';
  const newest = '2026-02-02T00:00:00.000Z';
  await admin.$client`
    update agent_talk_jobs set seen_state = 'needs', seen_state_at = ${stale}, seen_at = ${newest}
     where talk_id = ${read}`;
  await admin.$client`
    update agent_talk_jobs set seen_state = 'needs', seen_state_at = ${stale}, seen_at = null
     where talk_id = ${unread}`;

  await admin.$client.unsafe(SETTLE);

  const seen = async (id: string) => {
    const [row] = await admin.$client`
      select seen_state as state, seen_state_at as at from agent_talk_jobs where talk_id = ${id}`;
    return { state: row?.state, at: new Date(row?.at).toISOString() };
  };
  // Of the newest message they may read, and what they had where they may read none.
  expect(await seen(read)).toEqual({ state: 'open', at: newest });
  expect(await seen(unread)).toEqual({ state: 'open', at: stale });
});
