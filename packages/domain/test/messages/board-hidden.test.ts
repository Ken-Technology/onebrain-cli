// DEV-33778: a message the reader may not read. To a person in the talk it changes nothing: not the time,
// not the order, not the state, not a count. Somebody outside of the talk reads all of it or nothing of it.
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getBoardBrief, writeMessageSummary } from '../../src/index.ts';
import {
  answerTalk,
  type BoardTalk,
  getBoard,
  getJob,
  getTalk,
  listJobs,
  listNotes,
  listTalks,
  markTalk,
  putSession,
  searchMessages,
} from '../../src/messages/index.ts';
import {
  alice,
  ask,
  bob,
  ctx,
  describeJob,
  fx,
  jobAnswer,
  judge,
  lastRequest,
  pass,
  row,
  rows,
  rule,
  say,
  session,
  summarize,
  talkAnswer,
  talkOf,
  useSummaries,
  worker,
} from './summaries-fixture.ts';

useSummaries();

let carol: Caller; // a third person's agent
beforeAll(async () => {
  const { id } = await row<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'carol-laptop', ${fx.kenso}, 'user', ${fx.adminId}) returning id`);
  carol = {
    ...fx.asAdmin,
    kind: 'agent',
    role: 'editor',
    principalId: id,
    ownerPrincipalId: fx.adminId,
    actsAs: fx.adminId,
  };
});
beforeEach(async () => {
  for (const table of ['agent_board_visits', 'agent_talks', 'agent_sessions']) {
    await rows(sql`delete from ${sql.identifier(table)}`);
  }
  fx.sent.length = 0;
});

const LISTS = ['needs', 'waiting', 'between', 'inside'] as const;
const ids = (list: { data: { id: string }[] }) => list.data.map(({ id }) => id);
const talkFor = async (who: Caller, talk: string): Promise<BoardTalk> =>
  (await getTalk(ctx, who, { talk })).talk;
/** The lists of the first screen as this person has them, whole. */
const screen = async (who: Caller) => {
  const { since: _, ...board } = await getBoard(ctx, who, {});
  return board;
};
const lists = async (who: Caller) => {
  const board = await screen(who);
  return Object.fromEntries(LISTS.map((list) => [list, ids(board[list])]));
};
const judged = async () => {
  await judge();
  await rows(sql`update agent_jobs set access_checked_at = clock_timestamp()`);
};
/** Alice's agent told Bob's and Carol's the same, and everybody may read both. Another talk of theirs is older. */
const told = async () => {
  const [a, b, c] = [await session(alice), await session(bob), await session(carol)];
  await rule();
  const older = await talkOf(await say(a, await session(bob), 'Else', { minutesAgo: 6 }));
  const words = 'The interface has a new field';
  const talk = await talkOf(await say(a, b, words, { minutesAgo: 9 }));
  const copy = await say(a, c, words, { minutesAgo: 2 });
  expect(await talkOf(copy)).toBe(talk);
  await judged();
  return { a, b, c, talk, older, words };
};
let desks = 0;
/** A new agent of the workspace that acts for Bob: it counts as him, and reads with its own keys. */
const teamAgent = async (): Promise<Caller> => {
  const { id } = await row<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
    values ('agent', ${`help desk ${++desks}`}, ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
  return { ...bob, principalId: id, ownerPrincipalId: null, actsAs: id } as Caller;
};
const setState = (talk: string, state: string, minutesAgo: number) =>
  rows(sql`
    update agent_talks set state = ${state}, state_at = now() - make_interval(mins => ${minutesAgo}), needs_person_id = null
     where id = ${talk}`);

/** This message is in this talk, as if it had been sent there. A talk that has none left goes. */
const moveInto = async (talk: string, id: string) => {
  await rows(sql`update agent_messages set talk_id = ${talk} where id = ${id}`);
  await rows(sql`
    update agent_talks k set messages = m.n, last_at = m.at, access_checked_at = m.checked
      from (select talk_id, count(*)::int as n, max(created_at) as at,
                   case when bool_and(access_checked_at is not null) then min(access_checked_at) end as checked
              from agent_messages where talk_id is not null group by talk_id) m
     where m.talk_id = k.id and k.messages <> m.n`);
  await rows(sql`
    delete from agent_talks k where not exists (select 1 from agent_messages m where m.talk_id = k.id)`);
};

/** The paragraph that was asked for last. */
const writeBrief = () =>
  writeMessageSummary(
    worker,
    fx.deps,
    fx.sent.at(-1)?.data as Parameters<typeof writeMessageSummary>[2],
  );

describe('a new access rule', () => {
  it('leaves an answer unread that went to every agent in the talk, for each of its people', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    // Which of the two messages of the answer is the newest one hangs on their ids: more than one try.
    for (let round = 0; round < 3; round += 1) {
      const talk = await talkOf(await ask(a, b, `Which rate for ${round}?`, { minutesAgo: 9 }));
      await say(b, a, `Net for ${round}`, { minutesAgo: 8 });
      for (const who of [fx.asA, fx.asB]) {
        expect(await markTalk(ctx, who, { talk, done: true, read: true })).toMatchObject({
          done: true,
          unread: false,
        });
      }
      expect(await answerTalk(ctx, fx.asAdmin, { talk, text: `Take gross for ${round}` })).toEqual({
        sent: 2,
        checking: 0,
        refused: 0,
      });
      const before = await Promise.all([fx.asA, fx.asB].map((who) => talkFor(who, talk)));
      expect(before).toMatchObject(Array(2).fill({ done: false, unread: true }));
      await rule(`Salaries ${round}`);
      for (const who of [fx.asA, fx.asB]) {
        const page = await getTalk(ctx, who, { talk });
        expect(page.messages.at(-1)?.text).toBe(`Take gross for ${round}`);
        expect(page.talk).toMatchObject({
          done: false,
          unread: true,
          lastAt: page.messages.at(-1)?.at,
        });
        expect(ids(await listTalks(ctx, who, { list: 'between', limit: 50 }))).toContain(talk);
        expect(ids(await listTalks(ctx, who, { list: 'done', limit: 50 }))).not.toContain(talk);
      }
      await rows(sql`update access_rules set state = 'removed', removed_at = now()`);
      // The next round starts a talk of its own.
      await rows(sql`update agent_talks set last_at = last_at - interval '1 hour'`);
    }
  });
});

describe('a message that is hidden from a person in the talk', () => {
  it('moves neither its time nor its place, also after one that was for others and open', async () => {
    const { a, talk, older, words } = await told();
    const before = await screen(fx.asB);
    expect(ids(before.between)).toEqual([talk, older]);
    const page = await getTalk(ctx, fx.asB, { talk });
    expect(page.messages[0]?.to).toHaveLength(2);
    expect(page.talk.lastAt).toBe(page.messages.at(-1)?.at);
    // The same words to her own other agent go out unchecked, with her key.
    const own = { minutesAgo: 0, checked: false, keys: [fx.a] };
    const hidden = await say(a, await session(alice), words, own);
    expect(await talkOf(hidden)).toBe(talk);
    expect(await screen(fx.asB)).toEqual(before);
    expect(await getTalk(ctx, fx.asB, { talk })).toEqual(page);
    expect((await talkFor(fx.asA, talk)).messages).toBe(3);
    // Once everybody may read it, it is the last one for Bob too.
    await judged();
    expect(await talkFor(fx.asB, talk)).toMatchObject({ messages: 3 });
    expect((await talkFor(fx.asB, talk)).lastAt).toBe((await talkFor(fx.asA, talk)).lastAt);
  });

  it('keeps what he marked: a talk that is done stays so, and an unread one unread', async () => {
    const { a, talk, words } = await told();
    await markTalk(ctx, fx.asB, { talk, done: true, read: true });
    const hidden = () =>
      session(alice).then((to) => say(a, to, words, { minutesAgo: 0, checked: false }));
    await hidden();
    expect(await talkFor(fx.asB, talk)).toMatchObject({ done: true, unread: false });
    await markTalk(ctx, fx.asB, { talk, done: false, read: false });
    const { messages, talk: open } = await getTalk(ctx, fx.asB, { talk });
    expect(open).toMatchObject({ done: false, unread: true });
    await hidden();
    const seen = messages.at(-1)?.at;
    expect(await markTalk(ctx, fx.asB, { talk, done: true, read: true, seen })).toMatchObject({
      done: true,
      unread: false,
    });
  });

  it.each([
    ['waiting', 'waiting'],
    ['settled', 'between'],
  ])(
    'opens no talk again for him that was %s, until one comes that he may read',
    async (state, list) => {
      const { a, b, talk, words } = await told();
      await setState(talk, state, 1);
      const before = await screen(fx.asB);
      expect(ids(before[list as 'waiting'])).toContain(talk);
      const shown = await talkFor(fx.asB, talk);
      expect(shown.state).toBe(state);
      const own = { minutesAgo: 0, checked: false, keys: [fx.a] };
      await say(a, await session(alice), words, own);
      expect((await talkFor(fx.asA, talk)).state).toBe('open');
      expect(await screen(fx.asB)).toEqual(before);
      expect(await talkFor(fx.asB, talk)).toEqual(shown);
      expect(ids(await listTalks(ctx, fx.asB, { list: 'waiting', limit: 9 }))).toEqual(
        state === 'waiting' ? [talk] : [],
      );
      // His own next one opens it, at its own time and not at the hidden one's.
      await rows(sql`update agent_talks set state_at = now() - interval '30 seconds'`);
      const question = await ask(a, b, 'Is it clear?', { minutesAgo: 0 });
      await moveInto(talk, question);
      await say(b, a, 'It is', { minutesAgo: 0, to: question });
      const after = await talkFor(fx.asB, talk);
      expect(after).toMatchObject({ state: 'open', messages: 4 });
      expect(Date.parse(after.stateAt)).toBeGreaterThan(Date.now() - 20_000);
      expect((await lists(fx.asB)).between).toContain(talk);
    },
  );
  it('a question he may not read changes nothing for him', async () => {
    const { a, talk } = await told();
    const before = await talkFor(fx.asB, talk);
    const id = await ask(a, await session(alice), 'What does Dora earn?', {
      minutesAgo: 0,
      checked: false,
    });
    await moveInto(talk, id);
    expect(await talkFor(fx.asB, talk)).toEqual(before);
  });

  it('since he left the group that may read it puts the talk back to where he knew it', async () => {
    const { b, c, talk, older } = await told();
    const { id: ruleId } = await row<{ id: string }>(sql`
      update access_rules set principal_ids = array[${fx.b}]::uuid[] where state = 'active' returning id`);
    const { id: copy } = await row<{ id: string }>(sql`
      update agent_messages set access_keys = array[${ruleId}]::uuid[], created_at = now()
       where talk_id = ${talk} and to_id = ${c.id} returning id`);
    await rows(sql`
      update agent_talks set access_keys = array[${ruleId}]::uuid[],
             last_at = (select max(created_at) from agent_messages where talk_id = ${talk}) where id = ${talk}`);
    await rows(sql`
      update agent_talks set last_at = now() - interval '1 minute' where id = ${older}`);
    const page = await getTalk(ctx, fx.asB, { talk });
    expect(page.talk).toMatchObject({ messages: 2, lastAt: page.messages.at(-1)?.at });
    expect((await lists(fx.asB)).between).toEqual([talk, older]);
    await rows(sql`update access_rules set principal_ids = '{}' where id = ${ruleId}`);
    // The copy for Carol's agent is gone for him, and its time with it.
    const left = await getTalk(ctx, fx.asB, { talk });
    expect(left.messages.map(({ id }) => id)).not.toContain(copy);
    expect(left.talk).toMatchObject({ messages: 1, lastAt: left.messages[0]?.at });
    expect(left.talk.lastAt < page.talk.lastAt).toBe(true);
    for (const list of ['between', 'all'] as const) {
      expect(ids(await listTalks(ctx, fx.asB, { list, limit: 9 }))).toEqual([older, talk]);
    }
    expect(ids(await listTalks(ctx, fx.asB, { list: 'all', job: b.jobId, limit: 9 }))).toEqual([
      talk,
    ]);
  });

  it('is hidden without a rule too, when a private session told him and Carol the same', async () => {
    const [a, b, c] = [await session(alice), await session(bob), await session(carol)];
    await rows(sql`update agent_sessions set private = true where id = ${a.id}`);
    const words = 'The interface has a new field';
    const talk = await talkOf(await say(a, b, words, { minutesAgo: 9 }));
    const newer = await talkOf(await say(await session(alice), b, 'Else', { minutesAgo: 6 }));
    const before = await screen(fx.asB);
    expect(ids(before.between)).toEqual([newer, talk]);
    expect(await talkOf(await say(a, c, words, { minutesAgo: 1 }))).toBe(talk);
    expect(await screen(fx.asB)).toEqual(before);
    expect(ids((await screen(fx.asA)).between)).toEqual([talk, newer]);
    for (const list of ['all', 'between'] as const) {
      const input = { list, limit: 9 };
      expect(ids(await listTalks(ctx, fx.asB, { ...input, person: fx.adminId }))).toEqual([]);
      expect(ids(await listTalks(ctx, fx.asB, { ...input, job: c.jobId }))).toEqual([]);
      expect(ids(await listTalks(ctx, fx.asB, { ...input, job: b.jobId }))).toEqual([newer, talk]);
      expect(ids(await listTalks(ctx, fx.asB, { ...input, person: fx.a }))).toEqual([newer, talk]);
    }
  });

  it('gives him no title that rests on it', async () => {
    const { a, talk, words } = await told();
    await summarize(talk, talkAnswer({ title: 'The field is new', detail: 'Two agents know' }));
    const before = await talkFor(fx.asB, talk);
    expect(before.title).toBe('The field is new');
    await say(a, await session(alice), words, { minutesAgo: 0, checked: false });
    expect(await talkFor(fx.asB, talk)).toEqual(before);
    await rows(
      sql`update agent_talks set last_at = last_at - interval '10 minutes' where id = ${talk}`,
    );
    await summarize(talk, talkAnswer({ title: 'Three agents know the field', detail: 'And hers' }));
    expect((await talkFor(fx.asA, talk)).title).toBe('Three agents know the field');
    expect(await talkFor(fx.asB, talk)).toMatchObject({ title: words, detail: null });
  });
});

describe('a message with a key that a person in the talk does not hold', () => {
  /** Every answer this person gets about a job of theirs and a talk, and what a search finds. */
  const all = async (who: Caller, talk: string, job: string, words: string[]) => ({
    screen: await screen(who),
    talk: await getTalk(ctx, who, { talk }).catch(({ code }) => code),
    job: await getJob(ctx, who, job),
    notes: await listNotes(ctx, who, { job, limit: 9 }),
    jobs: await listJobs(ctx, who, { limit: 9 }),
    lists: await Promise.all(
      (['all', 'between', 'done', 'starred'] as const).map((list) =>
        listTalks(ctx, who, { list, limit: 9 }),
      ),
    ),
    found: await Promise.all(words.map((q) => searchMessages(ctx, who, { q, limit: 9 }))),
  });

  it('leaves them the talk, their messages and every count, whoever it was for', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const helper = await session(bob, { inside: b.client, agent: 'helper' });
    await rule();
    const talk = await talkOf(await say(a, b, 'The rate is net', { minutesAgo: 9 }));
    await say(b, a, 'Then the total has no tax', { minutesAgo: 8 });
    await say(helper, b, 'I read the table', { minutesAgo: 7 });
    const newer = await talkOf(await say(await session(alice), b, 'Else', { minutesAgo: 6 }));
    await judged();
    const words = ['rate', 'salary', 'table', 'secret'];
    const see = (who: Caller) => all(who, talk, b.jobId, words);
    const [before, others] = [await see(fx.asB), await see(fx.asAdmin)];
    expect(ids(before.screen.between)).toEqual([newer, talk]);
    expect(before.job).toMatchObject({ messages: 4, notes: 1 });
    expect(before.found.map(({ found }) => found.talks.data.length)).toEqual([1, 0, 0, 0]);

    // His agent got one more, and a note of One Brain's in its job: a rule covers both, and admits him.
    const { id: covers } = await row<{ id: string }>(
      sql`select id from access_rules where state = 'active'`,
    );
    const later = await say(a, b, 'The salary is 90,000', { minutesAgo: 2, keys: [covers] });
    expect(await talkOf(later)).toBe(talk);
    const note = await say(helper, b, 'A secret file changed', { minutesAgo: 1 });
    await rows(sql`
      update agent_messages set access_keys = array[${covers}]::uuid[], access_checked_at = now(), kind = 'notice',
             from_id = null, from_person_id = ${fx.a}, about_id = ${helper.id}
       where id = ${note}`);
    const admitted = await see(fx.asB);
    expect(admitted.job).toMatchObject({ messages: 6, notes: 2 });
    expect(admitted.talk).toMatchObject({ talk: { messages: 3 } });
    expect(ids(admitted.screen.between)).toEqual([talk, newer]);
    // It admits him no more.
    await rows(sql`update access_rules set principal_ids = '{}' where id = ${covers}`);
    expect(await see(fx.asB)).toEqual(before);
    // Its sender reads it, in the same talk.
    expect((await getTalk(ctx, fx.asA, { talk })).messages).toHaveLength(3);
    expect(ids((await screen(fx.asA)).between)).toEqual([talk, newer]);
    // Who is not in the talk loses all of it.
    const outside = await see(fx.asAdmin);
    expect(others.talk).toMatchObject({ talk: { messages: 2 } });
    expect(outside.talk).toBe('not_found');
    expect(ids(outside.screen.between)).toEqual([newer]);
    expect(outside.found.map(({ found }) => found.talks.data.length)).toEqual([0, 0, 0, 0]);
  });

  it('takes the talk away from who may read nothing in it, everywhere', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    await rule();
    const only = await say(a, b, 'The salary is 90,000', { minutesAgo: 2 });
    const talk = await talkOf(only);
    await judged();
    await markTalk(ctx, fx.asB, { talk, starred: true });
    expect((await screen(fx.asB)).starred.count).toBe(1);
    await judge([only]);
    const {
      screen: first,
      talk: opens,
      lists,
      found,
    } = await all(fx.asB, talk, b.jobId, ['salary']);
    expect(first).toMatchObject({ between: { count: 0 }, starred: { count: 0 } });
    expect(opens).toBe('not_found');
    expect(lists.flatMap(ids)).toEqual([]);
    expect(found[0]?.found.talks.data).toEqual([]);
    // One after the other: begun together, the second can be refused before anybody waits for it.
    for (const act of [
      () => markTalk(ctx, fx.asB, { talk, done: true }),
      () => answerTalk(ctx, fx.asB, { talk, text: 'Yes' }),
    ]) {
      await expect(act()).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('leaves their own words read, and says nothing of a newer one', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const talk = await talkOf(await say(a, b, 'Which rate?', { minutesAgo: 9 }));
    const later = await say(a, b, 'The salary is 90,000', { minutesAgo: 2 });
    await rule();
    await judge([later]);
    await markTalk(ctx, fx.asB, { talk, read: true });
    expect(await answerTalk(ctx, fx.asB, { talk, text: 'Net' })).toMatchObject({ sent: 1 });
    expect(await talkFor(fx.asB, talk)).toMatchObject({ messages: 2, unread: false });
  });

  it('closes the talk to a team agent, which reads with its own keys, on every list and count', async () => {
    const { id: bot } = await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', 'support bot', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
    const asBot = { ...bob, principalId: bot, ownerPrincipalId: null, actsAs: bot } as Caller;
    const [a, b] = [await session(alice), await session(bob)];
    await rule();
    const { id: forBot } = await row<{ id: string }>(sql`
      update access_rules set principal_ids = array[${bot}]::uuid[] where state = 'active' returning id`);
    const sent = [];
    for (const [i, minutesAgo] of [9, 7, 5].entries()) {
      const from = i === 0 ? a : await session(alice);
      sent.push(await say(from, b, `Rate ${i}`, { minutesAgo }));
    }
    const [mixed, his, its] = [
      await talkOf(sent[0] as string),
      await talkOf(sent[1] as string),
      await talkOf(sent[2] as string),
    ];
    // One more in each of two: Bob's key alone opens the first, and the agent's alone the other.
    const covered = await say(a, b, 'The salary is 90,000', { minutesAgo: 2 });
    expect(await talkOf(covered)).toBe(mixed);
    await judged();
    const key = (id: string, keys: string) =>
      rows(sql`
      update agent_messages set access_keys = array[${keys}]::uuid[], access_checked_at = now() where id = ${id}`);
    await key(covered, fx.b);
    await key(sent[2] as string, forBot);
    const between = async (who: Caller) => {
      const { between: list } = await screen(who);
      const input = { list: 'all', limit: 9 } as const;
      expect(list.count).toBe(list.data.length);
      expect(ids(await listTalks(ctx, who, input))).toEqual(ids(list));
      expect(ids(await listTalks(ctx, who, { ...input, job: b.jobId }))).toEqual(ids(list));
      expect(ids(await listTalks(ctx, who, { ...input, person: fx.b }))).toEqual(ids(list));
      return ids(list);
    };
    expect(await between(fx.asB)).toEqual([mixed, his]);
    expect(await between(asBot)).toEqual([its, his]);
    await expect(talkFor(asBot, mixed)).rejects.toMatchObject({ code: 'not_found' });
    await expect(talkFor(fx.asB, its)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('closes it to a team agent after a new rule too, when a word in it was not for its person', async () => {
    const asBot = await teamAgent();
    const [a, b] = [await session(alice), await session(bob)];
    const talk = await talkOf(
      await say(a, b, 'The rate is net', { minutesAgo: 9, checked: false }),
    );
    // Dora's word goes to both agents: the one to Alice's is neither from nor to Bob.
    expect(await answerTalk(ctx, fx.asAdmin, { talk, text: 'Take gross' })).toMatchObject({
      sent: 2,
    });
    expect((await talkFor(asBot, talk)).messages).toBe(3);
    await rule();
    await expect(talkFor(asBot, talk)).rejects.toMatchObject({ code: 'not_found' });
    expect(ids(await listTalks(ctx, asBot, { list: 'all', limit: 9 }))).toEqual([]);
    expect((await screen(asBot)).between).toMatchObject({ count: 0, data: [] });
    // Bob himself keeps it, with what went to his agent.
    expect((await talkFor(fx.asB, talk)).messages).toBe(2);
  });

  // What a model wrote about a talk names jobs. Who is alone in one reads the names of their own, and their
  // team agent read them too, as that person: it reads a job of theirs as anybody else does.
  it('tells a team agent nothing that was written about a talk before the rule, also where its person is alone in it', async () => {
    const asBot = await teamAgent();
    const [one, two] = [await session(bob), await session(bob)];
    const talk = await talkOf(
      await say(one, two, 'The rate is net', { minutesAgo: 9, checked: false }),
    );
    const title = 'Payroll asks billing for the rate';
    await summarize(talk, talkAnswer({ title, detail: null }));
    const told = async (who: Caller) => (await talkFor(who, talk)).title;
    const found = async (who: Caller) =>
      (await searchMessages(ctx, who, { q: 'payroll', limit: 9 })).found.talks.data.map(
        (hit) => hit.talk.id,
      );
    expect([await told(fx.asB), await told(asBot)]).toEqual([title, title]);
    expect([await found(fx.asB), await found(asBot)]).toEqual([[talk], [talk]]);
    await rule();
    await judged();
    // Everybody may read its one message now, and it is no secret to the agent. Its title is from before.
    expect((await talkFor(asBot, talk)).messages).toBe(1);
    const outside = await told(fx.asAdmin);
    expect(outside).not.toBe(title);
    expect([await told(fx.asB), await told(asBot)]).toEqual([title, outside]);
    expect([await found(fx.asB), await found(fx.asAdmin), await found(asBot)]).toEqual([
      [talk],
      [],
      [],
    ]);
    // The rule goes, and it is told as before.
    await rows(sql`delete from access_rules`);
    expect([await told(asBot), await found(asBot)]).toEqual([title, [talk]]);
  });

  it('does not pass for a talk of copies once a word of a person brought a job into it', async () => {
    const asBot = await teamAgent();
    const [a, b, boss] = [await session(alice), await session(bob), await session(bob)];
    // Bob's agent says later who started it: its job stays its own.
    const working = { harness: 'claude-code', session: b.client, state: 'working' } as const;
    await putSession(ctx, bob, { ...working, parent: boss.address });
    const covers = await rule();
    const talk = await talkOf(await say(a, b, 'The rate is net', { minutesAgo: 9 }));
    const covered = await say(a, b, 'The salary is 90,000', { minutesAgo: 8, keys: [covers] });
    expect(await talkOf(covered)).toBe(talk);
    await judged();
    await rows(
      sql`update agent_messages set access_keys = array[${covers}]::uuid[] where id = ${covered}`,
    );
    await rows(
      sql`update agent_talks set access_keys = array[${covers}]::uuid[] where id = ${talk}`,
    );
    await expect(talkFor(asBot, talk)).rejects.toMatchObject({ code: 'not_found' });
    // Bob's agent ends, and Bob answers on the board: his words go to who started it, in another job.
    await putSession(ctx, bob, { ...working, state: 'ended' });
    expect(await answerTalk(ctx, fx.asB, { talk, text: 'Go on' })).toMatchObject({ sent: 1 });
    await rows(sql`
      update agent_messages set access_keys = null, access_checked_at = clock_timestamp()
       where talk_id = ${talk} and by_person`);
    expect(
      await row(
        sql`select pair_low, cardinality(job_ids) as jobs from agent_talks where id = ${talk}`,
      ),
    ).toEqual({
      pair_low: null,
      jobs: 3,
    });
    await expect(talkFor(asBot, talk)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('what a model writes for a person in the talk', () => {
  it('stays as it was after a message that is hidden from them, and never rests on it', async () => {
    const { a, b, talk, words } = await told();
    await summarize(talk, talkAnswer({ title: 'The field is new', detail: null }));
    await getBoard(ctx, fx.asB, {});
    expect(await getBoardBrief(ctx, fx.asB)).toMatchObject({ state: 'writing' });
    fx.provider.script([{ answer: { text: '[The field is new](T1).' } }]);
    await writeBrief();
    const brief = await getBoardBrief(ctx, fx.asB);
    expect(brief).toMatchObject({ state: 'ready', text: [{ text: 'The field is new', talk }, {}] });
    await say(a, await session(alice), words, { minutesAgo: 0, checked: false });
    expect(await getBoardBrief(ctx, fx.asB)).toEqual(brief);
    // Once the sentence is written anew, from all messages, it is not for him.
    await pass(talk, 10);
    await summarize(talk, talkAnswer({ title: 'Three agents know the field', detail: null }));
    expect(await getBoardBrief(ctx, fx.asB)).toMatchObject({ state: 'none', text: [] });
    // Nor does the summary of his job tell it, which he alone reads.
    await rows(sql`
      update agent_jobs set open_messages = 0, unsummarized = 1, summarized_at = null where id = ${b.jobId}`);
    await describeJob(b, jobAnswer());
    expect(lastRequest()).toContain(words);
    expect(lastRequest()).not.toContain('Three agents');
  });
});

describe('a message that is hidden from somebody outside of the talk', () => {
  it('takes the whole talk away from them, everywhere at the same moment', async () => {
    const { a, b, older, words } = await told();
    const dora = fx.asAdmin; // Carol reads the second one from outside
    const outside = await talkOf(await say(a, b, 'Webhooks go first', { minutesAgo: 4 }));
    await rows(sql`update agent_board_visits set since = now() - interval '1 hour'`);
    await summarize(outside, talkAnswer({ title: 'Webhooks go first', detail: null }));
    for (const id of [outside, older]) await markTalk(ctx, dora, { talk: id, starred: true });
    // A paragraph that tells of it.
    await getBoard(ctx, dora, {});
    expect(await getBoardBrief(ctx, dora)).toMatchObject({ state: 'writing' });
    fx.provider.script([{ answer: { text: '[Webhooks](T1) go first.' } }]);
    await writeBrief();
    const seen = async () => {
      const board = await screen(dora);
      const page = await getJob(ctx, dora, a.jobId);
      const brief = await getBoardBrief(ctx, dora);
      return {
        listed: ids(board.between).includes(outside),
        between: board.between.count,
        starred: board.starred.count,
        ofJob: ids(page.talks).includes(outside),
        opens: await talkFor(dora, outside).then(
          () => true,
          ({ code }) => code !== 'not_found',
        ),
        told: brief.text.some((part) => part.talk === outside),
      };
    };
    expect(await seen()).toEqual({
      listed: true,
      between: 3,
      starred: 2,
      ofJob: true,
      opens: true,
      told: true,
    });
    // A message between two agents of Alice's, that nobody judged yet, comes into it.
    const id = await say(a, await session(alice), words, { minutesAgo: 0, checked: false });
    await moveInto(outside, id);
    expect(await seen()).toEqual({
      listed: false,
      between: 2,
      starred: 1,
      ofJob: false,
      opens: false,
      told: false,
    });
    expect((await talkFor(fx.asB, outside)).messages).toBe(1);
  });
});

describe('a session that turned private', () => {
  it('takes what it wrote and got before off the board of everybody who is not in it', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const helper = await session(alice, { inside: a.client, agent: 'helper' });
    const talk = await talkOf(
      await say(a, b, 'Before it was private', { minutesAgo: 9, checked: false }),
    );
    await say(helper, a, 'A note of its helper', { minutesAgo: 8, checked: false });
    expect((await getTalk(ctx, fx.asAdmin, { talk })).messages).toHaveLength(1);
    expect(await getJob(ctx, fx.asAdmin, a.jobId)).toMatchObject({ messages: 2, notes: 1 });
    expect((await screen(fx.asAdmin)).people.map(({ id }) => id)).toContain(fx.a);

    await putSession(ctx, alice, {
      harness: 'claude-code',
      session: a.client,
      state: 'working',
      private: true,
    });
    const gone = { code: 'not_found' };
    await expect(getTalk(ctx, fx.asAdmin, { talk })).rejects.toMatchObject(gone);
    await expect(getJob(ctx, fx.asAdmin, a.jobId)).rejects.toMatchObject(gone);
    await expect(listNotes(ctx, fx.asAdmin, { job: a.jobId, limit: 9 })).rejects.toMatchObject(
      gone,
    );
    // Bob's job held nothing else.
    await expect(getJob(ctx, fx.asAdmin, b.jobId)).rejects.toMatchObject(gone);
    expect(ids(await listTalks(ctx, fx.asAdmin, { list: 'all', limit: 9 }))).toEqual([]);
    expect((await screen(fx.asAdmin)).people.map(({ id }) => id)).not.toContain(fx.a);
    // Bob keeps what his agent was given, and Alice all of it.
    const texts = (await getTalk(ctx, fx.asB, { talk })).messages.map(({ text }) => text);
    expect(texts).toEqual(['Before it was private']);
    expect(await getJob(ctx, fx.asA, a.jobId)).toMatchObject({ messages: 2, notes: 1 });
  });

  it('answers in the talk of its question, which the two of them read alone from then on', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const question = await ask(b, a, 'Which rate?', { minutesAgo: 9 });
    const talk = await talkOf(question);
    await rows(sql`update agent_sessions set private = true where id = ${a.id}`);
    expect(await talkOf(await say(a, b, 'Net', { to: question, minutesAgo: 0 }))).toBe(talk);
    for (const who of [fx.asA, fx.asB]) {
      expect(await talkFor(who, talk)).toMatchObject({ messages: 2 });
      expect((await lists(who)).between).toEqual([talk]);
    }
    await expect(talkFor(fx.asAdmin, talk)).rejects.toMatchObject({ code: 'not_found' });
    expect((await lists(fx.asAdmin)).between).toEqual([]);
  });
});

describe('an answer of a session that turned private while it was asked', () => {
  it('leaves the time of the open talk alone, with no rule on', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const question = await ask(b, a, 'Which rate?', { minutesAgo: 9 });
    const talk = await talkOf(question);
    await rows(sql`
      update agent_talks set state_at = now() - interval '5 minutes' where id = ${talk}`);
    const before = await talkFor(fx.asAdmin, talk);
    expect(before.state).toBe('open');
    // The question was on its way when the session turned: it kept the workspace as audience.
    await rows(sql`alter table agent_sessions disable trigger agent_sessions_hidden`);
    await rows(sql`update agent_sessions set private = true where id = ${a.id}`);
    await rows(sql`alter table agent_sessions enable trigger agent_sessions_hidden`);
    const answer = await say(a, b, 'Net', { to: question, minutesAgo: 0 });
    const own = await talkOf(answer);
    expect(own).not.toBe(talk);
    for (const who of [fx.asAdmin, fx.asB]) {
      // Nothing says since when.
      const { state, stateAt, lastAt, messages } = await talkFor(who, talk);
      expect({ state, stateAt, lastAt, messages }).toEqual({
        state: 'open',
        stateAt: before.stateAt,
        lastAt: before.lastAt,
        messages: 1,
      });
    }
    // Who got the answer has that talk in the list, and nobody else.
    expect((await lists(fx.asB)).between).toEqual([own, talk]);
    expect((await lists(fx.asA)).between).toEqual([own, talk]);
    expect((await lists(fx.asAdmin)).between).toEqual([talk]);
  });
});

// DEV-34665: the policy of agent_talks asks the talk's own row before it asks agent_talk_closed, which reads
// the talk's messages. Every reader has to read the talks they read without that first question.
describe('the talks a reader may open, asked of the talk’s own row first', () => {
  /** The policy as it was, for the caller the settings name. */
  const BEFORE = sql`
    select k.id from agent_talks k
     where k.workspace_id = app_workspace_id()
       and case when k.audience_id = k.workspace_id
                     and (k.access_keys is null or k.access_keys <@ readable_access_keys())
                     and (agent_rules_since() is null or k.access_checked_at >= agent_rules_since()) then 0
                when message_person() = any (k.person_ids)
                     and (message_own() or not agent_talk_closed(k.id)) then 0
                else 1 end <> 1
     order by k.id`;
  const as = (who: Caller) => sql`
    select set_config('app.workspace_id', ${fx.kenso}, true), set_config('app.principal_id', ${who.principalId}, true),
           set_config('app.acts_as', ${who.actsAs}, true)`;
  const before = (who: Caller) =>
    fx.admin.transaction(async (tx) => {
      await tx.execute(as(who));
      return (await tx.execute<{ id: string }>(BEFORE)).map(({ id }) => id);
    });
  const now = (who: Caller) =>
    withPrincipal(ctx.db, who, async (tx) =>
      (await tx.execute<{ id: string }>(sql`select id from agent_talks order by id`)).map(
        ({ id }) => id,
      ),
    );
  /**
   * The same through the policy, with the number of talks agent_talk_closed was asked about for it. What a
   * connection counted and has not handed on yet is still in that view, so it is read before and after.
   */
  const asked = (who: Caller) =>
    fx.admin.transaction(async (tx) => {
      const calls = async () => {
        const [counted] = await tx.execute<{ n: number }>(sql`
          select coalesce(sum(calls), 0)::int as n from pg_stat_xact_user_functions
           where funcname = 'agent_talk_closed'`);
        return counted?.n ?? 0;
      };
      await tx.execute(sql`set local track_functions = 'all'`);
      await tx.execute(as(who));
      await tx.execute(sql`set local role onebrain_app`);
      const start = await calls();
      const talks = await tx.execute<{ id: string }>(sql`select id from agent_talks order by id`);
      return { talks: talks.map(({ id }) => id), calls: (await calls()) - start };
    });
  const key = (name: string, columns: { owner?: string; person?: string }) =>
    row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id, person_principal_id)
      values ('agent', ${`${name} ${++desks}`}, ${fx.kenso}, ${columns.owner ? 'user' : 'workspace'},
              ${columns.owner ?? null}, ${columns.person ?? null}) returning id`);

  it('are the same for every reader: with no rule, an old one, right after a new one, and when it is gone', async () => {
    const asBot = await teamAgent(); // counts as Bob, reads with its own keys
    const { id: hers } = await key('desk of alice', { person: fx.a });
    const asHers = { ...alice, principalId: hers, ownerPrincipalId: null, actsAs: hers } as Caller;
    const { id: alone } = await key('desk of nobody', {});
    const asAlone = { ...asHers, principalId: alone, actsAs: alone } as Caller;
    const { id: narrow } = await key('bob-one-folder', { owner: fx.b });
    const asNarrow = { ...bob, principalId: narrow } as Caller; // a key for one folder: its sessions are limited
    const readers: [string, Caller][] = [
      ['the person', fx.asB],
      ['an own agent', bob],
      ['a team agent', asBot],
      ['a limited key', asNarrow],
      ['a teammate', fx.asA],
      ['a teammate’s agent', alice],
      ['a teammate’s team agent', asHers],
      ['a team agent of nobody', asAlone],
      ['a third person', fx.asAdmin],
      ['a third person’s agent', carol],
    ];
    const talk = async (
      from: Caller,
      to: Caller,
      text: string,
      more: Parameters<typeof say>[3] = {},
    ) => say(await session(from), await session(to), text, more);
    // Between two people, inside one person's work, and nothing of Bob's.
    const plain = await talk(alice, bob, 'Plain to Bob');
    await talk(bob, bob, 'Bob to Bob');
    await talk(alice, carol, 'Alice to Carol');
    // What a session of the team agent's own key sent and was handed, also from its own person's laptop.
    const [its, hisOwn] = [await session(asBot), await session(bob)];
    await say(await session(alice), its, 'To the desk');
    await say(its, await session(alice), 'From the desk');
    await say(its, hisOwn, 'Desk to laptop');
    await say(hisOwn, its, 'Laptop to desk');
    await talk(asHers, bob, 'Her desk to Bob');
    await talk(asAlone, bob, 'Nobody’s desk to Bob');
    // The same words to several agents: a talk of copies, one of them with the desk in it.
    const [x, y] = [await session(alice), await session(alice)];
    const copy = await say(x, await session(bob), 'The interface has a new field', {
      minutesAgo: 9,
    });
    await say(x, await session(carol), 'The interface has a new field', { minutesAgo: 8 });
    await say(y, await session(asBot), 'The port is 8080', { minutesAgo: 7 });
    await say(y, await session(bob), 'The port is 8080', { minutesAgo: 6 });
    await say(y, await session(carol), 'The port is 8080', { minutesAgo: 5 });
    // A person's own word in a talk goes to every agent in it.
    await answerTalk(ctx, fx.asAdmin, { talk: await talkOf(plain), text: 'Take gross' });
    // What its person keeps to their own agents: a session that turned private, and one of a key for one folder.
    const [shut, one] = [await session(bob), await session(asNarrow)];
    await say(shut, await session(alice), 'Before it was private');
    await say(shut, await session(bob), 'Private to Bob');
    await say(shut, await session(asBot), 'Private to the desk');
    await say(await session(asBot), shut, 'The desk to private');
    await say(one, await session(alice), 'From one folder');
    await say(await session(bob), one, 'To one folder');
    await say(await session(asBot), one, 'The desk to one folder');
    await rows(sql`update agent_sessions set private = true where id = ${shut.id}`);
    await rows(sql`update agent_sessions set limited = true where id = ${one.id}`);
    // Those a rule will cover, each with a talk of its own and one more in a talk with a plain message.
    const [forBob, forBot, forAlice] = [
      await talk(alice, bob, 'Only Bob holds this'),
      await talk(alice, bob, 'Only the desk holds this'),
      await talk(alice, bob, 'Only Alice holds this'),
    ];
    const z = await session(alice);
    const mixed = await say(z, its, 'A plain one first');
    const inMixed = await say(z, its, 'Only Alice holds this too');
    expect(await talkOf(inMixed)).toBe(await talkOf(mixed));
    const same = async (state: string) => {
      const seen: Record<string, number> = {};
      for (const [name, who] of readers) {
        const talks = await now(who);
        expect(talks, `${state}: ${name}`).toEqual(await before(who));
        seen[name] = talks.length;
      }
      return seen;
    };
    const all = (await rows(sql`select 1 from agent_talks`)).length;

    const open = await same('no rule');
    expect(open['the person']).toBe(all);
    expect(open['a team agent']).toBeGreaterThan(0);
    expect(open['a team agent']).toBeLessThan(all);

    // Three rules, and everything is judged since the newest of them.
    const [bobs, bots, alices] = [await rule('Bob'), await rule('Desk'), await rule('Alice')];
    await rows(
      sql`update access_rules set principal_ids = array[${asBot.principalId}]::uuid[] where id = ${bots}`,
    );
    await rows(
      sql`update access_rules set principal_ids = array[${fx.a}]::uuid[] where id = ${alices}`,
    );
    const fresh = await same('right after the first rules');
    expect(fresh['a team agent']).toBeGreaterThan(0);
    expect(fresh['a team agent']).toBeLessThan(open['a team agent'] as number);
    await judged();
    const cover = (id: string, rule: string) =>
      rows(sql`
        update agent_messages set access_keys = array[${rule}]::uuid[], access_checked_at = clock_timestamp()
         where id = ${id}`);
    await cover(forBob, bobs);
    await cover(forBot, bots);
    await cover(forAlice, alices);
    await cover(inMixed, alices);
    const old = await same('an old rule');
    expect(old['a team agent']).toBeGreaterThan(fresh['a team agent'] as number);
    expect(old['a third person']).toBeLessThan(open['a third person'] as number);

    // A new rule: nothing is judged since. Then half of the talks are, and then all of them.
    await rule('Newest');
    const after = await same('right after a new rule');
    expect(after['a team agent']).toBeLessThan(old['a team agent'] as number);
    expect(after['a team agent']).toBeGreaterThan(0);
    // Of the same words to Bob's agent and Carol's, the copy to Bob's is judged, and the other is not. Whoever
    // may read one of them has read them all, so the desk reads that talk, with no session of its key in it.
    await rows(
      sql`update agent_messages set access_checked_at = clock_timestamp() where id = ${copy}`,
    );
    await same('with one copy of the same words judged since');
    expect(await now(asBot)).toContain(await talkOf(copy));
    await rows(sql`
      update agent_messages set access_checked_at = clock_timestamp()
       where talk_id in (select id from agent_talks order by id limit ${Math.floor(all / 2)})`);
    await same('with half of them judged since');
    // One whose time on the talk is from before: the talk's own row says no, and so did the function.
    await rows(sql`update agent_messages set access_checked_at = clock_timestamp()`);
    expect(await same('with all of them judged since')).toEqual(old);

    await rows(
      sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
    );
    await same('once the rules are gone');
  }, 60_000);

  it('asks agent_talk_closed right after a new rule only for the talks with a session of the team agent’s own key', async () => {
    const asBot = await teamAgent();
    const a = await session(alice);
    const TALKS = 40;
    for (let i = 0; i < TALKS; i += 1) await say(a, await session(bob), `Rate ${i}`);
    const own = await talkOf(await say(a, await session(asBot), 'To the desk'));
    // With no rule everybody reads them, and nobody is asked about any.
    const open = await asked(asBot);
    expect([open.talks.length, open.calls]).toEqual([TALKS + 1, 0]);
    await rule();
    const { talks, calls } = await asked(asBot);
    expect(talks).toEqual([own]);
    // It was 41: one for each talk of its person.
    expect(calls).toBe(1);
    expect(await before(asBot)).toEqual([own]);
    // Its person and their own agents are never asked about.
    expect(await asked(fx.asB)).toMatchObject({ calls: 0 });
    expect((await asked(bob)).talks).toHaveLength(TALKS + 1);
    // Once they are judged it reads them again, and is asked about none: everybody may read them.
    await judged();
    const settled = await asked(asBot);
    expect(settled.talks).toHaveLength(TALKS + 1);
    expect(settled.calls).toBe(0);
  }, 60_000);
});
