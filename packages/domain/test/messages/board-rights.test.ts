// DEV-33778: what the message board tells a reader of what they may not read: what was written about a
// talk, what somebody else works on, and that another message exists at all. And how far a mark goes,
// what a visit gives the paragraph on top, and what one broken value does.
import type { Caller } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptField, getBoardBrief, writeMessageSummary } from '../../src/index.ts';
import {
  answerTalk,
  type BoardTalk,
  boardParts,
  getBoard,
  getJob,
  getTalk,
  listJobs,
  listNotes,
  listTalks,
  markTalk,
} from '../../src/messages/index.ts';
import {
  type Agent,
  alice,
  ask,
  bob,
  ctx,
  describeJob,
  fx,
  inKenso,
  jobAnswer,
  judge,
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

const LISTS = ['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'] as const;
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
// Every test starts with an empty board.
beforeEach(async () => {
  for (const table of ['agent_board_visits', 'agent_talks', 'agent_sessions']) {
    await rows(sql`delete from ${sql.identifier(table)}`);
  }
  fx.sent.length = 0;
});

/** One value as a model or a hook leaves it: sealed for its row and its column. */
const write = (column: string, id: string, text: string) =>
  inKenso(async (tx) => {
    const [table, name] = column.split('.') as [string, string];
    const sealed = Buffer.from(await encryptField(tx, ctx, fx.kenso, column, id, text));
    await tx.execute(
      sql`update ${sql.identifier(table)} set ${sql.identifier(name)} = ${sealed} where id = ${id}`,
    );
  });
const set = (talk: string, values: SQL) =>
  rows(sql`update agent_talks set ${values} where id = ${talk}`);
const ids = (list: { data: { id: string }[] }) => list.data.map(({ id }) => id);
const board = (who: Caller, person?: string) => getBoard(ctx, who, { person });
const list = (who: Caller, name: (typeof LISTS)[number], person?: string) =>
  listTalks(ctx, who, { list: name, limit: 50, person });
/** Every answer a reader gets, in one text: the one time that is a visit's own is left out. */
const everything = async (who: Caller, of: { talks: string[]; jobs: string[] }) => {
  const people = [undefined, fx.a, fx.b, fx.adminId];
  const none = (error: { code?: string }) => {
    if (error.code === 'not_found') return 'none';
    throw error;
  };
  const answers: unknown[] = [];
  for (const person of people) {
    const { since: _, ...first } = await board(who, person);
    answers.push(first, await listJobs(ctx, who, { person, limit: 50 }));
    for (const name of LISTS) answers.push(await list(who, name, person));
  }
  for (const talk of of.talks) answers.push(await getTalk(ctx, who, { talk }).catch(none));
  for (const job of of.jobs) {
    answers.push(await getJob(ctx, who, job).catch(none));
    answers.push(await listNotes(ctx, who, { job, limit: 50 }).catch(none));
    answers.push(await listTalks(ctx, who, { list: 'all', job, limit: 50 }));
  }
  return JSON.stringify(answers, null, 1);
};

describe('what was written about a talk', () => {
  /** A talk of Alice's and Bob's agents with the texts of a model. */
  const written = async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const talk = await talkOf(await ask(b, a, 'Which rate do you take?'));
    await write('agent_talks.title_enc', talk, 'Secret title');
    await write('agent_talks.detail_enc', talk, 'Secret detail');
    await set(talk, sql`summarized_at = now()`);
    await rows(sql`insert into agent_talk_marks (workspace_id, person_id, talk_id, starred_at)
                   select ${fx.kenso}, p, ${talk}, now() from unnest(${`{${fx.a},${fx.b}}`}::uuid[]) p`);
    return { a, b, talk };
  };
  const shown = async (who: Caller, a: Agent, talk: string) => {
    const first = await board(who);
    const page = await getJob(ctx, who, a.jobId);
    const lists = await Promise.all(LISTS.map((name) => list(who, name)));
    const all = [
      ...[first.needs, first.between, ...lists, page.talks].flatMap(({ data }) => data),
      ...(page.needs ? [page.needs] : []),
      (await getTalk(ctx, who, { talk })).talk,
    ];
    expect(all.every(({ id }) => id === talk)).toBe(true);
    return all;
  };

  it('shows nowhere once a new rule holds, until it is written anew', async () => {
    const { a, talk } = await written();
    const before = await shown(fx.asA, a, talk);
    expect(before).toHaveLength(6); // between, all, between, starred, the job's talks, itself
    for (const one of before) {
      expect(one).toMatchObject({
        title: 'Secret title',
        detail: 'Secret detail',
      });
    }
    await rule();
    await judge();
    await rows(sql`update agent_jobs set access_checked_at = now()`);
    for (const who of [fx.asA, fx.asB]) {
      const now = await shown(who, a, talk);
      expect(now.length).toBeGreaterThanOrEqual(5);
      for (const one of now) {
        expect(one).toMatchObject({
          title: 'Which rate do you take?',
          detail: null,
        });
      }
    }
    await set(talk, sql`summarized_at = clock_timestamp()`);
    expect((await getTalk(ctx, fx.asB, { talk })).talk.title).toBe('Secret title');
  });

  it('stays with a person who is alone in the talk', async () => {
    const [one, two] = [await session(alice), await session(alice)];
    const talk = await talkOf(await ask(one, two, 'Which rate?'));
    await write('agent_talks.title_enc', talk, 'My own title');
    await set(talk, sql`summarized_at = now()`);
    await rule();
    expect((await getTalk(ctx, fx.asA, { talk })).talk.title).toBe('My own title');
    await judge();
    expect((await getTalk(ctx, fx.asB, { talk })).talk.title).toBe('Which rate?');
  });
});

describe('what somebody else works on', () => {
  it('is called by its person while a rule is on, never by the words of its task', async () => {
    const lead = await session(alice, { task: 'Fire Dora in January, quietly' });
    const helper = await session(alice, {
      inside: lead.client,
      agent: 'one',
      task: 'Letter for Dora',
    });
    const his = await session(bob, { task: 'Webhooks of the shop' });
    const talk = await talkOf(await ask(helper, his, 'Is it deployed?'));
    await say(helper, lead, 'A routine note');
    const names = async (who: Caller) => {
      const { jobs, agents, talk: shown } = await getTalk(ctx, who, { talk });
      expect(shown.jobs.every((id) => jobs.some((job) => job.id === id))).toBe(true);
      const label = (job: string) => jobs.find(({ id }) => id === job)?.label;
      return {
        hers: label(lead.jobId),
        his: label(his.jobId),
        agents: agents.map(({ name }) => name).sort(),
      };
    };
    expect(await names(fx.asB)).toMatchObject({ hers: 'Fire Dora in' });
    await rule();
    const both = { talks: [talk], jobs: [lead.jobId, his.jobId] };
    const closed = { hers: 'A job of a@test', his: 'Webhooks of the' };
    const agents = [helper.address, 'Webhooks of the lead'].sort();
    expect(await names(fx.asB)).toEqual({ ...closed, agents });
    expect(await everything(fx.asB, both)).not.toContain('Dora');
    // Once every message was judged, too: the words of a task are nobody's message.
    await judge();
    await rows(sql`update agent_jobs set access_checked_at = now()`);
    expect(await names(fx.asB)).toEqual({ ...closed, agents });
    expect(await everything(fx.asB, both)).not.toContain('Dora');
    expect((await getJob(ctx, fx.asB, lead.jobId)).job).toMatchObject({ title: null, now: null });
    expect(await names(fx.asA)).toMatchObject({ hers: 'Fire Dora in', his: 'A job of b@test' });

    // A summary for everybody, written since the rule, gives it a name.
    await say(lead, his, 'It goes out on Monday');
    await describeJob(lead, jobAnswer({ label: 'Release', title: 'The release' }));
    await rows(sql`update agent_jobs set access_checked_at = clock_timestamp()`);
    const { open } = await row(
      sql`select summary_open as open from agent_jobs where id = ${lead.jobId}`,
    );
    if (!open) {
      await rows(
        sql`update agent_jobs set summary_open = true, summarized_at = clock_timestamp() where id = ${lead.jobId}`,
      );
    }
    expect(await names(fx.asB)).toMatchObject({ hers: 'Release' });
    // Until the next rule.
    await rule('Bonuses');
    expect(await names(fx.asB)).toMatchObject({ hers: 'A job of a@test' });
    // Its messages are judged anew, and its summary is still the old one.
    await rows(sql`update agent_jobs set access_checked_at = clock_timestamp()`);
    expect(await names(fx.asB)).toMatchObject({ hers: 'A job of a@test' });
    expect((await getJob(ctx, fx.asB, lead.jobId)).job.title).toBeNull();
  });
});

describe('a message the reader may not read', () => {
  /** The same words from Alice's agent to Bob's and to Carol's, in one talk, with a rule on. */
  const copies = async (judged: boolean) => {
    const [a, b, c] = [await session(alice), await session(bob), await session(carol)];
    const words = 'The interface has a new field';
    await rule();
    const talk = await talkOf(await say(a, b, words, { minutesAgo: 9, checked: judged }));
    // A second talk of theirs, after it: the order of the two is a thing to see as well.
    const later = await say(a, await session(bob), 'Else', { minutesAgo: 6, checked: judged });
    const other = await talkOf(later);
    const mine = { talks: [talk, other], jobs: [a, b, c].map(({ jobId }) => jobId) };
    // A talk opens with its first message. These were sent earlier than the test wrote them. The state
    // changes with its time, as in the product: the rows of the readers follow a new state.
    for (const one of mine.talks) {
      await set(one, sql`state = 'waiting'`);
      await set(one, sql`state = 'open', state_at = last_at`);
    }
    if (judged) await rows(sql`update agent_jobs set access_checked_at = now()`);
    const copy = async () => {
      // As the server stores one that is sent while a rule is on: with its person's key.
      const id = await say(a, c, words, { minutesAgo: 1, checked: false, keys: [fx.a] });
      expect(await talkOf(id)).toBe(talk);
      return id;
    };
    return { a, b, c, talk, other, mine, copy };
  };

  it.each([
    ['nothing was judged yet', false],
    ['what came before was judged', true],
  ])(
    'changes nothing at all for them: not a row, a number, a time or an order, when %s',
    async (_, judged) => {
      const { b, c, talk, mine, copy } = await copies(judged);
      // Carol's job is one that Bob knows from a talk of theirs.
      await say(c, b, 'By the way', { minutesAgo: 7, checked: judged });
      await markTalk(ctx, fx.asB, { talk, read: true, starred: true });
      const before = await everything(fx.asB, mine);
      expect(before).toContain('The interface has a new field');
      const id = await copy();
      expect(await everything(fx.asB, mine)).toBe(before);
      // Nor when it was judged, and Bob does not hold its key.
      await rows(
        sql`update agent_messages set access_keys = array[gen_random_uuid()], access_checked_at = now() where id = ${id}`,
      );
      await set(
        talk,
        sql`access_keys = array[gen_random_uuid()], access_checked_at = ${judged ? sql`now()` : null}`,
      );
      expect(await everything(fx.asB, mine)).toBe(before);
      // Alice wrote it, and has both.
      const hers = await getTalk(ctx, fx.asA, { talk });
      expect(hers.talk).toMatchObject({ messages: 2, jobs: expect.arrayContaining(mine.jobs) });
    },
  );

  it('does not bring a talk back from Done, and does not take it to the top', async () => {
    const { a, talk, other, copy } = await copies(false);
    expect(ids(await list(fx.asB, 'between'))).toEqual([other, talk]);
    await copy();
    expect(ids(await list(fx.asB, 'between'))).toEqual([other, talk]);
    expect(ids(await list(fx.asA, 'between'))).toEqual([talk, other]);
    await markTalk(ctx, fx.asB, { talk, done: true, read: true });
    await say(a, await session(carol), 'The interface has a new field', { checked: false });
    expect(ids(await list(fx.asB, 'done'))).toEqual([talk]);
    expect((await getTalk(ctx, fx.asB, { talk })).talk).toMatchObject({
      done: true,
      unread: false,
    });
    // Alice may read it, and theirs comes back.
    await markTalk(ctx, fx.asA, { talk, done: true });
    expect(ids(await list(fx.asA, 'done'))).toEqual([talk]);
    await say(a, await session(carol), 'The interface has a new field', {
      minutesAgo: 0,
      checked: false,
    });
    expect(ids(await list(fx.asA, 'done'))).toEqual([]);
  });

  it('does not open a settled talk again for them', async () => {
    const { talk, copy } = await copies(false);
    await set(talk, sql`state = 'settled', state_at = now() - interval '7 minutes'`);
    const before = (await getTalk(ctx, fx.asB, { talk })).talk;
    expect(before.state).toBe('settled');
    await copy();
    expect((await getTalk(ctx, fx.asA, { talk })).talk.state).toBe('open');
    expect((await getTalk(ctx, fx.asB, { talk })).talk).toEqual(before);
  });

  it('with person= tells nobody that somebody else got a copy', async () => {
    const { talk, copy } = await copies(false);
    await copy();
    for (const name of LISTS) {
      expect(ids(await list(fx.asB, name, fx.adminId)), name).toEqual([]);
    }
    expect((await board(fx.asB, fx.adminId)).people.map(({ id }) => id)).not.toContain(fx.adminId);
    expect(ids(await list(fx.asB, 'between', fx.a))).toContain(talk);
    expect(ids(await list(fx.asA, 'between', fx.adminId))).toEqual([talk]);
  });

  it('is no talk for who only wrote in it themselves, beyond their own words', async () => {
    const [one, two] = [await session(alice), await session(alice)];
    const talk = await talkOf(await ask(one, two, 'Which rate?', { minutesAgo: 9 }));
    await answerTalk(ctx, fx.asB, { talk, text: 'Take the net one' });
    await rule();
    const mine = { talks: [talk], jobs: [one.jobId, two.jobId] };
    const shown = await getTalk(ctx, fx.asB, { talk });
    expect(shown.messages.map(({ text }) => text)).toEqual(['Take the net one']);
    expect(ids(await list(fx.asB, 'between'))).toEqual([talk]);
    const before = await everything(fx.asB, mine);
    await say(one, two, 'Then net it is', { minutesAgo: 0, checked: false });
    expect(await everything(fx.asB, mine)).toBe(before);
  });
});

describe('a mark with `seen`', () => {
  const talkWith = async () => {
    const [a, b] = [await session(alice), await session(alice)];
    return { a, b, talk: await talkOf(await ask(a, b, 'Which rate?', { minutesAgo: 9 })) };
  };
  const open = async (talk: string): Promise<{ talk: BoardTalk; at: string; n: number }> => {
    const page = await getTalk(ctx, fx.asA, { talk });
    return { talk: page.talk, at: page.messages.at(-1)?.at as string, n: page.messages.length };
  };

  it('leaves a message unread that came in between, and brings the talk back from Done', async () => {
    const { a, b, talk } = await talkWith();
    const { at } = await open(talk);
    await say(b, a, 'Net, as always', { minutesAgo: 2 });
    expect(await markTalk(ctx, fx.asA, { talk, done: true, read: true, seen: at })).toEqual({
      done: false,
      starred: false,
      unread: true,
    });
    expect((await open(talk)).talk).toMatchObject({ done: false, unread: true });
    expect(ids(await list(fx.asA, 'between'))).toEqual([talk]);
    expect(ids(await list(fx.asA, 'done'))).toEqual([]);
    // Without it a mark covers the whole talk, as before.
    expect(await markTalk(ctx, fx.asA, { talk, done: true, read: true })).toMatchObject({
      done: true,
      unread: false,
    });
  });

  it('covers the last message, whose time has more digits than the page got', async () => {
    const { talk } = await talkWith();
    const exact = sql`date_trunc('second', now()) - interval '1 minute' + interval '123456 microseconds'`;
    await rows(sql`update agent_messages set created_at = ${exact} where talk_id = ${talk}`);
    await set(talk, sql`last_at = ${exact}, first_at = ${exact}`);
    const { at } = await open(talk);
    expect(at).toMatch(/\.123Z$/);
    expect(await markTalk(ctx, fx.asA, { talk, done: true, read: true, seen: at })).toMatchObject({
      done: true,
      unread: false,
    });
    expect((await open(talk)).talk).toMatchObject({ done: true, unread: false });
    // The time of the line in the list does the same.
    const { data } = await list(fx.asA, 'done');
    expect(data[0]?.lastAt).toBe(at);
  });

  it('covers copies that the page shows as one message', async () => {
    const [a, b, c] = [await session(alice), await session(bob), await session(carol)];
    const talk = await talkOf(await say(a, b, 'A new field', { minutesAgo: 5 }));
    await say(a, c, 'A new field', { minutesAgo: 1 });
    const { at, n } = await open(talk);
    expect(n).toBe(1);
    const marked = await markTalk(ctx, fx.asA, { talk, done: true, read: true, seen: at });
    expect(marked).toMatchObject({ done: true, unread: false });
  });

  it('takes nothing back from an older tab, and never goes past the last message', async () => {
    const { a, b, talk } = await talkWith();
    const old = (await open(talk)).at;
    await say(b, a, 'Net', { minutesAgo: 2 });
    await markTalk(ctx, fx.asA, { talk, done: true, read: true, seen: (await open(talk)).at });
    expect(await markTalk(ctx, fx.asA, { talk, done: true, read: true, seen: old })).toMatchObject({
      done: true,
      unread: false,
    });
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    await markTalk(ctx, fx.asA, { talk, done: true, read: true, seen: ahead });
    await say(a, b, 'Thanks, then this is it', { minutesAgo: 0 });
    expect((await open(talk)).talk).toMatchObject({ done: false, unread: true });
    expect(await markTalk(ctx, fx.asA, { talk, read: false, seen: old })).toMatchObject({
      unread: true,
    });
  });
});

describe('a visit', () => {
  it('gives the paragraph its time, and the board opens what its links lead to', async () => {
    const [a, b] = [await session(alice), await session(bob, { task: 'Webhooks of the shop' })];
    const talk = await talkOf(await ask(a, b, 'Which first?', { minutesAgo: 5 }));
    await summarize(talk, talkAnswer({ title: 'Webhooks merge first', detail: null }));
    // Their last look ended 40 minutes ago: a new visit starts, and since then there is news.
    await board(fx.asA);
    await rows(sql`update agent_board_visits set seen_at = now() - interval '40 minutes'`);
    const { since } = await board(fx.asA);
    expect(Math.abs(Date.now() - 40 * 60_000 - Date.parse(since))).toBeLessThan(20_000);
    fx.sent.length = 0;
    expect(await getBoardBrief(ctx, fx.asA)).toMatchObject({ state: 'writing', since });
    const asked = fx.sent.map(({ data }) => data as Parameters<typeof writeMessageSummary>[2]);
    expect(asked).toMatchObject([{ personId: fx.a, talkIds: [talk] }]);
    fx.provider.script([{ answer: { text: '[Webhooks](J1) go first, [as agreed](T1).' } }]);
    await writeMessageSummary(
      worker,
      fx.deps,
      asked[0] as Parameters<typeof writeMessageSummary>[2],
    );
    const ready = await getBoardBrief(ctx, fx.asA);
    expect(ready).toMatchObject({ state: 'ready', since, messages: 1 });
    const links = ready.text.flatMap(({ job, talk }) => job ?? talk ?? []);
    expect(links).toHaveLength(2);
    for (const { job, talk } of ready.text) {
      if (job) expect((await getJob(ctx, fx.asA, job)).job.id).toBe(job);
      if (talk)
        expect((await getTalk(ctx, fx.asA, { talk })).talk.title).toBe('Webhooks merge first');
    }
    // Another look within the visit keeps its time, and so the paragraph.
    expect((await board(fx.asA)).since).toBe(since);
    expect(await getBoardBrief(ctx, fx.asA)).toEqual(ready);
  });
});

describe('one broken value', () => {
  it('reads as none, and the rest of the screen stands', async () => {
    const [a, b] = [await session(alice, { task: 'Invoices' }), await session(alice)];
    const talk = await talkOf(await ask(a, b, 'Which rate?'));
    await write('agent_talks.detail_enc', talk, 'It follows the table');
    await say(await session(alice, { inside: a.client, agent: 'one' }), a, 'A note');
    for (const [table, column, id] of [
      ['agent_talks', 'title_enc', talk],
      ['agent_sessions', 'task_enc', a.id],
      ['agent_jobs', 'summary_enc', a.jobId],
      ['agent_jobs', 'label_enc', a.jobId],
    ] as const) {
      await rows(
        sql`update ${sql.identifier(table)} set ${sql.identifier(column)} = '\\x0102030405' where id = ${id}`,
      );
    }
    const { between, jobs, notes } = await board(fx.asA);
    expect(between.data).toMatchObject([{ id: talk, title: null, detail: 'It follows the table' }]);
    expect(jobs.find(({ id }) => id === a.jobId)).toMatchObject({ label: a.address, title: null });
    expect(notes.data).toMatchObject([{ job: a.jobId, notes: 1, text: null }]);
    const page = await getJob(ctx, fx.asA, a.jobId);
    expect(page.summary).toEqual([]);
    expect((await getTalk(ctx, fx.asA, { talk })).messages).toMatchObject([
      { text: 'Which rate?' },
    ]);
  });
});

describe('a job', () => {
  it('shows its state line and its title to others only when its summary is for everybody', async () => {
    const lead = await session(alice);
    await say(await session(alice, { inside: lead.client, agent: 'one' }), lead, 'A note');
    await write('agent_jobs.now_enc', lead.jobId, 'Writes the letter');
    await write('agent_jobs.title_enc', lead.jobId, 'The letter');
    const seen = async (who: Caller) => (await getJob(ctx, who, lead.jobId)).job;
    expect(await seen(fx.asA)).toMatchObject({ now: 'Writes the letter', title: 'The letter' });
    expect(await seen(fx.asB)).toMatchObject({ now: null, title: null });
    await rows(sql`update agent_jobs set summary_open = true where id = ${lead.jobId}`);
    expect(await seen(fx.asB)).toMatchObject({ now: 'Writes the letter', title: 'The letter' });
  });

  it('that its summary links to is in the answer, and one the reader may not read is plain text', async () => {
    const [a, open, shut] = [
      await session(alice),
      await session(alice, { task: 'Webhooks of the shop' }),
      await session(alice, { task: 'The letter', private: true }),
    ];
    for (const lead of [a, open, shut]) {
      const inside = { inside: lead.client, agent: 'one', private: lead === shut };
      await say(await session(alice, inside), lead, 'A note');
    }
    const parts = [
      { text: 'After ' },
      { text: 'Webhooks', job: open.jobId },
      { text: ' and ' },
      { text: 'this', job: shut.jobId },
    ];
    await write('agent_jobs.summary_enc', a.jobId, boardParts.seal(parts));
    await rows(sql`update agent_jobs set summary_open = true where id = ${a.jobId}`);
    const hers = await getJob(ctx, fx.asA, a.jobId);
    expect(hers.summary).toEqual(parts);
    expect(hers.jobs.map(({ id }) => id)).toEqual(expect.arrayContaining([open.jobId, shut.jobId]));
    const his = await getJob(ctx, fx.asB, a.jobId);
    expect(his.summary).toEqual([...parts.slice(0, 3), { text: 'this' }]);
    expect(his.jobs.map(({ id }) => id)).toContain(open.jobId);
    expect(JSON.stringify(his)).not.toContain(shut.jobId);
  });
});

it('somebody who left is still named, in what their agents wrote', async () => {
  const gone = await row<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'Dora', 'dora@test', ${fx.kenso}) returning id`);
  await rows(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${gone.id}, 'editor')`,
  );
  const dora: Caller = { ...fx.asB, principalId: gone.id, actsAs: gone.id };
  const [hers, a] = [await session(dora), await session(alice)];
  const talk = await talkOf(await ask(hers, a, 'Which rate?'));
  const person = async () => {
    const { people, jobs } = await getTalk(ctx, fx.asA, { talk });
    const job = jobs.find(({ id }) => id === hers.jobId);
    return people.find(({ id }) => id === job?.person)?.name;
  };
  expect(await person()).toBe('Dora');
  await rows(sql`delete from workspace_members where principal_id = ${gone.id}`);
  expect(await person()).toBe('Someone who left');
  expect((await board(fx.asA)).people).toContainEqual({
    id: gone.id,
    name: 'Someone who left',
    me: false,
  });
});

it('an id in capitals is the same id, on every route', async () => {
  const [a, b] = [await session(alice), await session(alice)];
  const helper = await session(alice, { inside: a.client, agent: 'one', private: true });
  const talk = await talkOf(await ask(a, b, 'Which rate?'));
  await say(helper, a, 'A note');
  await say(await session(alice), a, 'By the way');
  const [job, person, agent] = [a.jobId, fx.a, helper.id];
  type Ids = Record<'talk' | 'job' | 'person' | 'agent', string>;
  const routes: Record<string, (ids: Ids) => Promise<unknown>> = {
    board: async ({ person }) => ({ ...(await board(fx.asA, person)), since: null }),
    talks: ({ person, job }) => listTalks(ctx, fx.asA, { list: 'all', person, job, limit: 9 }),
    'talks of a person': ({ person }) => list(fx.asA, 'all', person),
    'one shelf of a person': ({ person }) => list(fx.asA, 'between', person),
    talk: ({ talk }) => getTalk(ctx, fx.asA, { talk }),
    job: ({ job }) => getJob(ctx, fx.asA, job),
    notes: ({ job, agent }) => listNotes(ctx, fx.asA, { job, agent, limit: 9 }),
    jobs: ({ person }) => listJobs(ctx, fx.asA, { person, limit: 9 }),
    mark: ({ talk }) => markTalk(ctx, fx.asA, { talk, starred: true }),
  };
  const small: Ids = { talk, job, person, agent };
  const capital = Object.fromEntries(
    Object.entries(small).map(([name, id]) => [name, id.toUpperCase()]),
  ) as Ids;
  for (const ruled of [false, true]) {
    if (ruled) await rule();
    for (const [name, route] of Object.entries(routes)) {
      const answer = await route(small);
      expect(JSON.stringify(answer), name).toMatch(/[0-9a-f]{8}-|starred/);
      expect(await route(capital), `${name}, ${ruled}`).toEqual(answer);
    }
  }
});
