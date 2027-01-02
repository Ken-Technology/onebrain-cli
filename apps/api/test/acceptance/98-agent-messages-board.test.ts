// The steps of the acceptance table about the message board: what a person sees of the talks, what their
// answer does, and what the search finds and does not. What these tests leave to a run by hand is in
// the table at the top of 98-agent-messages-address.test.ts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  endAll,
  keyOf,
  made,
  ruleOn,
  type Session,
  session,
  startTeam,
  summarized,
  type Team,
  talkOf,
  until,
} from './agent-messages-world.ts';
import { type Json, type Rest, type Stack, startStack } from './helpers.ts';

let stack: Stack;
let team: Team;
let keys: { alice: string; bob: string; admin: string };

beforeAll(async () => {
  stack = await startStack();
  team = await startTeam(stack);
  keys = {
    alice: await keyOf(team.alice, 'alice@test'),
    bob: await keyOf(team.bob, 'bob@test'),
    admin: await keyOf(team.admin, 'admin@test'),
  };
}, 120_000);
afterAll(() => endAll(stack), 90_000);

/** One asks, and the other answers. */
async function talk(asks: Session, answers: Session, question: string, answer: string) {
  const id = await asks.send(answers.address, question, { needs_reply: true });
  await answers.message({ reply_to: id, text: answer });
}
const get = (who: Rest, path: string): Promise<Json> => made(who.get(path), 200);
const search = async (who: Rest, q: string): Promise<Json> =>
  made(who.post('agent-board/search', { q }), 200);
const idsOf = (list: Json): string[] => list.data.map(({ id }: Json) => id);
const textsOf = ({ messages }: Json): string[] => messages.map(({ text }: Json) => text);

/**
 * Everything the board says to somebody, on each of its pages: every list with its count, the paragraph
 * on top, the jobs, and the people. But for the time of the look itself.
 */
async function boardOf(who: Rest) {
  const { since: _, looked: __, ...first } = await get(who, 'agent-board');
  const { since: ___, ...brief } = await get(who, 'agent-board/brief');
  const every = ['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'];
  const [jobs, log, agents, ...lists] = await Promise.all(
    [
      ...['agent-board/jobs', 'agent-messages', 'agent-sessions'],
      ...every.map((list) => `agent-board/talks?list=${list}`),
    ].map((path) => get(who, path)),
  );
  return { first, brief, lists: lists as [Json, ...Json[]], jobs, log, agents };
}

it('22. a question that two agents of Bob’s settled is one line with the outcome for Alice, and its messages are one click below', async () => {
  const [one, two] = [
    await session(stack, keys.bob, { task: 'Build the report' }),
    await session(stack, keys.bob, { task: 'Draw the charts' }),
  ];
  await talk(one, two, 'Do the charts take cents?', 'No, whole euros. I round them');
  const outcome = { title: 'The charts take whole euros', detail: 'The report rounds nothing.' };
  await summarized(stack, outcome);

  const id = await talkOf(stack, one);
  const { between, needs, people } = await get(team.alice, 'agent-board');
  expect(between).toMatchObject({
    data: [{ id, state: 'settled', messages: 2, unread: true, ...outcome }],
    count: 1,
  });
  expect([needs.count, people.map(({ name }: Json) => name)]).toEqual([
    0,
    expect.arrayContaining(['bob']),
  ]);
  const opened = await get(team.alice, `agent-board/talks/${id}`);
  expect(textsOf(opened)).toEqual(['Do the charts take cents?', 'No, whole euros. I round them']);
  expect(opened.agents.map(({ address }: Json) => address).sort()).toEqual(
    [one.address, two.address].sort(),
  );
});

it('23. a talk that ended with two answers asks no person: both agents hear that it is theirs to settle, and a person’s word still reaches both', async () => {
  const alices = await session(stack, keys.alice, { task: 'Build the invoice page' });
  const bobs = await session(stack, keys.bob, { task: 'Build the invoice API' });
  const [toAlice, toBob] = [await alices.line(), await bobs.line()];
  await talk(alices, bobs, 'Do we round each line or the total?', 'Each line, the API does so');
  await alices.send(bobs.address, 'I keep on rounding the total');
  await summarized(stack, {
    ...{ state: 'disagreement', messages: [2, 3], title: 'Page and API round in two ways' },
    question: 'What do we round?',
  });

  const id = await talkOf(stack, bobs);
  for (const who of [team.alice, team.bob]) {
    expect(idsOf((await get(who, 'agent-board')).needs)).toEqual([]);
    expect((await get(who, `agent-board/talks/${id}`)).talk).toMatchObject({
      state: 'open',
      ask: null,
    });
  }
  for (const [line, other] of [
    [toAlice, bobs],
    [toBob, alices],
  ] as const) {
    const told = await line.says('went on with different answers');
    expect(told.show).toContain(`You and ${other.address} went on with different answers`);
    expect(told.wake).toBe(true);
  }

  const text = 'Round only the total, once';
  const sent = await team.alice.post(`agent-board/talks/${id}/answer`, { text });
  expect([sent.status, sent.body]).toMatchObject([201, { sent: 2, checking: 0, refused: 0 }]);
  const [hers, his] = [await toAlice.says(text), await toBob.says(text)];
  expect(hers.show).toMatch(/^<onebrain-message from="alice \(your user\)"/);
  expect(his.show).toMatch(/^<onebrain-message from="alice \(a person on your user's team\)"/);
  expect([hers.wake, his.wake]).toEqual([true, true]);
  const after = await get(team.alice, `agent-board/talks/${id}`);
  expect(textsOf(after).at(-1)).toBe(text);
  await summarized(stack, { title: 'Only the total is rounded' });
  expect(idsOf((await get(team.alice, 'agent-board')).needs)).toEqual([]);
});

it('24. after two agents of Bob’s talked in a private folder the board says to Alice what it said before, to the last count', async () => {
  // The first look asks for the paragraph on top, which is then written.
  await summarized(stack, {}, async () => {
    for (const who of [team.alice, team.bob]) await get(who, 'agent-board/brief');
  });
  const before = await boardOf(team.alice);
  const own = await boardOf(team.bob);
  expect([before.brief.state, before.lists[0].count]).toEqual(['ready', 2]);
  const task = 'Write to the tax office';
  const one = await session(stack, keys.bob, { private: true, task });
  const two = await session(stack, keys.bob, { private: true, task });
  await talk(one, two, 'Is the pelican letter out?', 'Yes, since Monday');
  await summarized(stack, { title: 'The pelican letter is out' });
  expect(await boardOf(team.alice)).toEqual(before);
  const id = await talkOf(stack, one);
  const none = await team.alice.get('agent-board/talks/00000000-0000-4000-8000-000000000000');
  const his = await team.alice.get(`agent-board/talks/${id}`);
  expect([his.status, his.body]).toEqual([404, none.body]);
  // It is there: Bob has one talk more, with its outcome.
  const after = await boardOf(team.bob);
  expect(after.lists[0].count).toBe(own.lists[0].count + 1);
  expect(after.lists[0].data[0]).toMatchObject({ id, title: 'The pelican letter is out' });
});

it('26. `bill` in the search, and what stands there while she types it, finds the talks, jobs and notes that name src/billing.ts or say "billing", newest first', async () => {
  const bobs = await session(stack, keys.bob, { task: 'Rework the invoices' });
  const helper = await session(stack, keys.bob, { parent: bobs.address, task: 'Write tests' });
  await helper.send(bobs.address, 'The tests of src/billing.ts pass');
  await helper.send(bobs.address, 'The tests of the logo pass');
  // A job is found by its summary.
  const summary = 'The billing takes EUR now.';
  await summarized(stack, { label: 'Invoices', title: 'Invoices in EUR', summary });
  const alices = await session(stack, keys.alice, { task: 'Move the stock page' });
  const third = await session(stack, keys.bob, { task: 'Draw the logo' });
  await talk(alices, bobs, 'Who changes src/billing.ts?', 'I do, until Friday');
  await talk(third, alices, 'Is the billing address on the logo page?', 'No');
  const stranger = await session(stack, keys.admin, { task: 'Look at the logo' });
  await talk(stranger, third, 'Is the logo blue?', 'Yes');

  const marked = ({ piece: { text, marks } }: Json) =>
    marks.map(([from, to]: [number, number]) => text.slice(from, to));
  // `bill` is also the stem of "billing", which finds it as a whole word. `bi` and `bil` are only its start.
  for (const typed of ['bi', 'bil', 'bill']) {
    const { found, jobs } = await search(team.alice, typed);
    const { talks, jobs: inJobs, notes } = found;
    expect([typed, ...talks.data.map(({ piece }: Json) => piece.text)]).toEqual([
      typed,
      'Is the billing address on the logo page?',
      'Who changes src/billing.ts?',
    ]);
    const jobOf = (id: string): Json => jobs.find((job: Json) => job.id === id);
    expect(inJobs.data.map(({ job }: Json) => jobOf(job).label)).toEqual(['Invoices']);
    expect(inJobs.data[0].piece.text).toContain(summary);
    expect(notes.data.map(({ note }: Json) => note.text)).toEqual([
      'The tests of src/billing.ts pass',
    ]);
    // What to mark is the word, wherever it stands in a name.
    const all = [...talks.data, ...inJobs.data, ...notes.data];
    expect(all.flatMap(marked)).toEqual(['billing', 'billing', 'billing', 'billing']);
  }
});

// The last one: from here on a rule is in force.
it('27. a word that stands only in Alice’s private folder, or that an access rule hides, finds Bob what a word nobody wrote finds him', async () => {
  const people = (await made(team.admin.post('groups', { name: 'people' }))).id;
  for (const name of ['alice', 'admin']) {
    await made(team.admin.post(`groups/${people}/members`, { email: `${name}@test` }));
  }
  const one = await session(stack, keys.alice, { private: true });
  const two = await session(stack, keys.alice, { private: true });
  await talk(one, two, 'Where is the walrus file?', 'In the safe');

  /** The whole answer to a search, with the word itself taken out. */
  const answer = async (who: Rest, word: string) =>
    JSON.parse(JSON.stringify(await search(who, word)).replaceAll(word, '?'));
  const nothing = await answer(team.bob, 'zeppelin');
  expect(nothing).toEqual({
    found: {
      talks: { data: [], more: false },
      jobs: { data: [], more: false },
      notes: { data: [], more: false },
    },
    ...{ people: [], jobs: [], agents: [] },
  });
  const isHidden = async (word: string) => {
    expect([word, await answer(team.bob, word)]).toEqual([word, nothing]);
    expect(JSON.stringify(await boardOf(team.bob))).not.toContain(word);
    // The word is there for who may read it.
    expect((await search(team.alice, word)).found.talks.data).toHaveLength(1);
  };
  // Before there is a rule, which would keep the talk from Bob by itself.
  await isHidden('walrus');

  await ruleOn(stack, team, 'Salaries', people);
  const from = await session(stack, keys.alice);
  const to = await session(stack, keys.admin);
  await stack.model.script([{ answer: { answers: [{ n: 1, rules: [1], unsure: false }] } }]);
  await from.send(to.address, 'Dana gets the ocelot bonus');
  await stack.runJobs();
  // The admin is one of the people it is for, so it gets there once it was checked.
  await until('the message is there', async () => (await to.waiting()).length === 1);
  for (const word of ['walrus', 'ocelot']) await isHidden(word);
}, 60_000);
