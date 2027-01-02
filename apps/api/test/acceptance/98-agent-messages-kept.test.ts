// The steps of the acceptance table about what is kept: of a talk after 30 days, and of One Brain on a
// machine after `onebrain disconnect`. What these tests leave to a run by hand is in the table at the
// top of 98-agent-messages-address.test.ts.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv, QUEUES } from '@onebrain/core';
import { closeDb, createDb } from '@onebrain/db';
import { LocalKeyStore } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { jobs } from '../../../worker/src/jobs/index.ts';
import {
  endAll,
  keyOf,
  machine,
  made,
  session,
  startTeam,
  summarized,
  type Team,
  talkOf,
} from './agent-messages-world.ts';
import { type Json, runCli, type Stack, startStack } from './helpers.ts';

const purgeDeleted = jobs[QUEUES.purgeDeleted];

let stack: Stack;
let team: Team;

beforeAll(async () => {
  stack = await startStack();
  team = await startTeam(stack);
}, 120_000);
afterAll(() => endAll(stack), 90_000);

/** The daily job that deletes the text of old messages, as the worker runs it. */
const runDaily = async () => {
  const db = createDb(stack.workerUrl, { max: 1 });
  try {
    await purgeDeleted({ db, keys: new LocalKeyStore('/unused'), env: loadEnv({}) }, {});
  } finally {
    await closeDb(db);
  }
};
const passes = (days: number) =>
  stack.adminSql`update agent_messages set created_at = created_at - ${`${days} days`}::interval`;

it('25. after 31 days the outcome of a talk is still there, and its messages say that they were deleted', async () => {
  const [hers, his] = [await keyOf(team.alice, 'alice@test'), await keyOf(team.bob, 'bob@test')];
  const [alices, bobs] = [await session(stack, hers), await session(stack, his)];
  const id = await alices.send(bobs.address, 'Do we round each line?', { needs_reply: true });
  await bobs.message({ reply_to: id, text: 'No, only the total' });
  const outcome = { title: 'Only the total is rounded', detail: 'Each line keeps its cents.' };
  await summarized(stack, outcome);
  const talk = await talkOf(stack, bobs);
  const opened = () => made(team.alice.get(`agent-board/talks/${talk}`), 200);
  const texts = ({ messages }: Json) => messages.map((one: Json) => one.text);
  const log = async () => {
    const { code, stdout, stderr } = await runCli(stack, ['message', 'log'], { apiKey: hers });
    expect([code, stderr]).toEqual([0, '']);
    return stdout.split('\n').filter((line) => line.startsWith('  '));
  };
  const both = ['Do we round each line?', 'No, only the total'];

  await passes(29);
  await runDaily();
  expect(texts(await opened())).toEqual(both);
  expect((await log()).sort()).toEqual(both.map((text) => `  ${text}`));

  await passes(2);
  await runDaily();
  const after = await opened();
  expect(after.talk).toMatchObject({ ...outcome, state: 'settled', messages: 2 });
  expect(texts(after)).toEqual([null, null]);
  expect(await log()).toEqual(['  (deleted)', '  (deleted)']);
  const [first] = (await made(team.alice.get('agent-board/talks'), 200)).data;
  expect([first.id, first.title]).toEqual([talk, outcome.title]);
  // The text is gone, not hidden: from the rows, and from the words a search looks through. The
  // outcome is found by its own.
  const [left] = await stack.adminSql`
    select count(*)::int as rows, count(m.text_enc)::int as texts, count(w.id)::int as words
      from agent_messages m left join agent_message_words w on w.id = m.id`;
  expect(left).toEqual({ rows: 2, texts: 0, words: 0 });
  const finds = async (q: string) =>
    (await made(team.alice.post('agent-board/search', { q }), 200)).found.talks.data.length;
  expect([await finds('total'), await finds('round')]).toEqual([1, 1]);
  expect(await finds('No')).toBe(0);
});

it('20. `onebrain disconnect` leaves every settings file byte for byte as it was before `connect`', async () => {
  const laptop = await machine(stack, 'alice@test');
  const files = Object.keys(laptop.before);
  expect(files).toHaveLength(5);
  // Each of the four clients got something: this is no machine that nothing happened to.
  const connected = laptop.settings();
  const changed = Object.keys(connected).filter((path) => connected[path] !== laptop.before[path]);
  for (const client of ['.claude.json', '.claude/', '.codex/', '.cursor/', '.gemini/']) {
    expect(changed.join('\n')).toContain(client);
  }
  // It was used, too: a session with messages, whose folder is there.
  const window = await laptop.claude(laptop.repository('acme-app', 'main'));
  await window.prompt('Build the invoice page');
  await window.addressIn();
  await window.end();
  const mail = join(laptop.home, '.config/onebrain/mail');
  expect(existsSync(join(mail, 'claude-code', window.id))).toBe(true);

  const gone = await laptop.cli(['disconnect']);
  expect([gone.code, gone.err]).toEqual([0, '']);
  expect(laptop.settings()).toEqual(laptop.before);
  expect(existsSync(mail)).toBe(false);
}, 60_000);
