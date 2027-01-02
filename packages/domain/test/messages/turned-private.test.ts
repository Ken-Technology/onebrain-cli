// DEV-33784: one rule for a session that turned private, asked of every place a message shows in.
//
// Its earlier messages and talks are for its own person, and for whoever sent a message or was given it,
// who keeps that one. Nobody else reads them, finds them, or learns of them by a count, an order or a
// time. The board, the search, the log, the waiting mail, the export and the summaries have to answer the
// same: so the first test asks each of them one question for each reader, "which of these messages do you have?".
// The answer is written once, in READS, and nowhere else.
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { busyError, DomainError } from '../../src/errors.ts';
import {
  answerTalk,
  checkMessages,
  countBoard,
  exportJobs,
  exportMessages,
  exportTalks,
  getBoard,
  getBoardBrief,
  getJob,
  getTalk,
  listMessages,
  listNotes,
  putSession,
  receivedMessages,
  searchMessages,
  takeMessages,
  touchFile,
} from '../../src/messages/index.ts';
import { TEAMMATE_NOTE_MEANS } from '../../src/messages/words.ts';
import {
  type Agent,
  alice,
  ask,
  bob,
  ctx,
  describeJob,
  fx,
  jobAnswer,
  lastRequest,
  row,
  rows,
  rule,
  say,
  sentJobs,
  sentTalks,
  session,
  summarize,
  talkAnswer,
  talkOf,
  tick,
  useSummaries,
  worker,
} from './summaries-fixture.ts';

useSummaries();

let carol: Caller; // the agent of a third person, the admin, who is in none of it
let desk: Caller; // an agent of the workspace that acts for Bob
beforeAll(async () => {
  const third = await row<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'carol-laptop', ${fx.kenso}, 'user', ${fx.adminId}) returning id`);
  carol = {
    ...fx.asAdmin,
    kind: 'agent',
    role: 'editor',
    principalId: third.id,
    ownerPrincipalId: fx.adminId,
    actsAs: fx.adminId,
  };
  const team = await row<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
    values ('agent', 'help desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
  desk = { ...bob, principalId: team.id, ownerPrincipalId: null, actsAs: team.id } as Caller;
});
beforeEach(async () => {
  for (const table of ['agent_board_visits', 'agent_talks', 'agent_sessions']) {
    await rows(sql`delete from ${sql.identifier(table)}`);
  }
  fx.sent.length = 0;
});

/** Each message by the one word that only it has. */
const WORDS = {
  out: 'quokka', // the session that turns wrote it to Bob's agent
  back: 'wombat', // Bob's agent wrote it to that session, where it still waits
  own: 'bilby', // from that session to another agent of its own person
  inside: 'dugong', // a note of its sub-agent, inside its job
  side: 'tapir', // of another session of its job, in a talk that the session is in
  kept: 'gecko', // a note between two other sessions of its job: the session is not in it
  open: 'okapi', // between two agents of Bob: nothing of the session
  waits: 'numbat', // the session wrote it to Bob's agent, which has not taken it yet
  told: 'narwhal', // One Brain told another agent of Bob of the session, by its branch
  heard: 'ocelot', // and the session of that agent
} as const;
type Name = keyof typeof WORDS;
const NAMES = Object.keys(WORDS) as Name[];
const only = (...names: Name[]): Name[] => NAMES.filter((name) => names.includes(name));

const gone = async <T>(asked: Promise<T>): Promise<T | null> =>
  asked.catch((error: unknown) => {
    if (error instanceof DomainError && error.code === 'not_found') return null;
    throw error;
  });
const iso = (time: string | Date) => new Date(time).toISOString();
/** Something to wait for, and what ends the wait. */
const gate = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
};
const newest = (times: string[]) => times.toSorted().at(-1);
/** That many statements wait for a lock, each with these words in it. */
const waitsFor = (many: number, part: string) =>
  expect
    .poll(
      async () =>
        (
          await rows<{ query: string }>(sql`
            select query from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`)
        ).map(({ query }) => query.includes(part)),
      { timeout: 10_000 },
    )
    .toEqual(Array(many).fill(true));

/** Alice's session `a`, what was written around it, and how its folder is marked private. */
async function around() {
  const a = await session(alice, { task: 'Aardvark ledger' });
  const helper = await session(alice, { inside: a.client, agent: 'helper' });
  // Two more sessions of that job, each with a folder of its own: they do not turn with it.
  const partner = await session(alice, { parent: a.address });
  const other = await session(alice, { parent: a.address });
  const a2 = await session(alice, { task: 'Zebra desk' });
  const [g, g2] = [await session(bob, { task: 'Call panel' }), await session(bob)];
  expect([helper, partner, other].map(({ jobId }) => jobId)).toEqual([a.jobId, a.jobId, a.jobId]);

  const id = {} as Record<Name, string>;
  id.out = await say(a, g, 'The quokka plan is ready', { minutesAgo: 20 });
  id.back = await say(g, a, 'A wombat answer for you', { minutesAgo: 19 });
  id.own = await say(a, a2, 'The bilby stays with us', { minutesAgo: 18 });
  id.inside = await say(helper, a, 'A dugong note inside the job', { minutesAgo: 17 });
  id.open = await say(g, g2, 'The okapi count is for all', { minutesAgo: 16 });
  id.side = await say(partner, g, 'The tapir is on its side', { minutesAgo: 15 });
  id.kept = await say(partner, other, 'A gecko note for all', { minutesAgo: 14 });
  id.waits = await say(a, g, 'The numbat still waits', { minutesAgo: 5 });
  // Two sessions changed one file: each is told of the other, by Bob's call, which came second. It is
  // his other session, so that the talk of the pair stays quiet and a model may write about it.
  const file = { repo: 'acme-app', path: 'src/pond.ts' };
  await touchFile(ctx, alice, { ...file, session: a.address, branch: 'narwhal-branch' });
  await touchFile(ctx, bob, { ...file, session: g2.address, branch: 'ocelot-branch' });
  const notice = async (to: Agent, about: Agent) =>
    (
      await row<{ id: string }>(sql`
        select id from agent_messages where kind = 'notice' and to_id = ${to.id} and about_id = ${about.id}`)
    ).id;
  id.told = await notice(g2, a);
  id.heard = await notice(a, g2);

  const stored = await rows<{ id: string; at: string; talk: string | null }>(sql`
    select id, created_at as at, talk_id as talk from agent_messages where workspace_id = ${fx.kenso}`);
  const at = Object.fromEntries(stored.map((one) => [one.id, iso(one.at)]));
  const named = (ids: string[]) => NAMES.filter((name) => ids.includes(id[name]));
  /** The talks, each with its messages. */
  const talks = new Map<string, Name[]>();
  for (const { id: message, talk } of stored) {
    if (talk) talks.set(talk, only(...(talks.get(talk) ?? []), ...named([message])));
  }
  const pair = await talkOf(id.out);
  // One talk of the two jobs, with a message in it that the session neither wrote nor got.
  expect(talks.get(pair)).toEqual(only('out', 'back', 'side', 'waits'));
  expect(talks.get(await talkOf(id.told))).toEqual(only('told', 'heard'));
  expect([await talkOf(id.inside), await talkOf(id.kept)]).toEqual([null, null]);
  // All of it arrived but these two.
  const waiting = { back: a, waits: g } as const;
  await rows(sql`
    update agent_messages set state = 'delivered', delivered_at = now()
     where id <> all(${`{${[id.back, id.waits].join(',')}}`}::uuid[])`);

  const turn = (state: 'working' | 'ended' = 'working') =>
    putSession(ctx, alice, { harness: 'claude-code', session: a.client, state, private: true });
  const sessions = [a, partner, other, a2, g, g2];
  return {
    a,
    helper,
    partner,
    other,
    a2,
    g,
    g2,
    sessions,
    id,
    pair,
    talks,
    at,
    named,
    turn,
    waiting,
  };
}
type World = Awaited<ReturnType<typeof around>>;

/** What each place answers to "which of these messages do you have?". */
const places = (world: World) => {
  const { talks, named } = world;
  return {
    /** GET agent-messages, which `onebrain message log` prints. */
    log: async (who: Caller) =>
      named((await listMessages(ctx, who, { limit: 100 })).map((one) => one.id)),
    /** The board: each talk's page, and the notes of the job. */
    board: async (who: Caller) => {
      const pages = await Promise.all(
        [...talks.keys()].map((talk) => gone(getTalk(ctx, who, { talk }))),
      );
      const notes = await gone(listNotes(ctx, who, { job: world.a.jobId, limit: 50 }));
      return named([
        ...pages.flatMap((page) => page?.messages.map((one) => one.id) ?? []),
        ...(notes?.data.map((one) => one.id) ?? []),
      ]);
    },
    /** POST agent-board/search, by the word that only this message has. */
    search: async (who: Caller) => {
      const found: Name[] = [];
      for (const name of NAMES) {
        const hits = (await searchMessages(ctx, who, { q: WORDS[name], limit: 9 })).found;
        const pieces = [...hits.talks.data, ...hits.notes.data].map(({ piece }) => piece.text);
        if (pieces.some((text) => text.includes(WORDS[name]))) found.push(name);
        // Nothing else comes by it: no job, and nothing that only says there is more.
        expect(hits.jobs, `${name}: jobs`).toEqual({ data: [], more: false });
        expect([hits.talks.more, hits.notes.more], `${name}: more`).toEqual([false, false]);
      }
      return found;
    },
    /** GET agent-messages/waiting, asked for every session there is: a reader gets the mail of their own. */
    waiting: async (who: Caller) => {
      const mail = await Promise.all(
        world.sessions.map((one) => gone(takeMessages(ctx, who, one.address))),
      );
      return named(mail.flatMap((page) => page?.map((one) => one.id) ?? []));
    },
    /** GET export: agent-messages.jsonl, with the word of each message in its text. */
    export: async (who: Caller) => {
      const lines = await withPrincipal(ctx.db, who, (tx) =>
        exportMessages(tx, ctx, who, { after: null, limit: 500 }),
      );
      const texts = lines.flatMap(({ line }) => (line?.text ? [line.text] : []));
      return NAMES.filter((name) => texts.some((text) => text.includes(WORDS[name])));
    },
    /** The talks of GET export (agent-talks.jsonl), and how many messages each says it has. */
    exportedTalks: async (who: Caller) => {
      const lines = await withPrincipal(ctx.db, who, (tx) =>
        exportTalks(tx, ctx, who, { after: null, limit: 500 }),
      );
      return lines.flatMap(({ line }) =>
        line ? [{ talk: line.id, messages: line.messages }] : [],
      );
    },
    /** The jobs of GET export (agent-jobs.jsonl), what it counts, and every word of its three files. */
    exportedJobs: async (who: Caller) =>
      withPrincipal(ctx.db, who, async (tx) => {
        const page = { after: null, limit: 500 };
        const jobs = await exportJobs(tx, ctx, who, page);
        const files = [
          await exportTalks(tx, ctx, who, page),
          await exportMessages(tx, ctx, who, page),
        ];
        const lines = jobs.flatMap(({ line }) => line ?? []);
        const words = [...files.flat().flatMap(({ line }) => line ?? []), ...lines];
        return { lines, counts: await countBoard(tx), words: JSON.stringify(words) };
      }),
  };
};

describe('a session that turned private', () => {
  it('is one question with one answer in every place, for each reader', async () => {
    const world = await around();
    const { a, g, id, pair, talks, at } = world;
    const asked = places(world);
    const all = NAMES;
    // A model wrote about both jobs and their talk, for everybody.
    await describeJob(a, jobAnswer({ label: 'Aardvark ledger', now: 'Plans the kinkajou' }));
    await describeJob(g, jobAnswer({ label: 'Call panel', now: 'Hears of the kinkajou' }));
    await summarize(pair, talkAnswer({ title: 'The kinkajou plan stands' }));
    const finds = async (who: Caller, q: string) => {
      const hits = (await searchMessages(ctx, who, { q, limit: 9 })).found;
      return [
        ...hits.talks.data.map((hit) => hit.talk.id),
        ...hits.jobs.data.map((hit) => hit.job),
      ];
    };
    // Before: everybody reads all of it, in every place.
    for (const who of [fx.asA, fx.asB, fx.asAdmin, carol, desk]) {
      expect(await asked.log(who)).toEqual(all);
      expect(await asked.board(who)).toEqual(all);
      expect(await asked.search(who)).toEqual(all);
      expect(await asked.export(who)).toEqual(all);
      expect((await finds(who, 'kinkajou')).sort()).toEqual([pair, a.jobId, g.jobId].sort());
    }
    // Each person looks at the board for the first time, and One Brain is asked for their paragraph.
    const people = [fx.asA, fx.asB, fx.asAdmin];
    for (const who of people) {
      expect((await getBoard(ctx, who, {})).looked).toBe(false);
      expect(await getBoardBrief(ctx, who)).toMatchObject({ state: 'writing' });
    }
    await rows(sql`update agent_board_visits set seen_at = now() - interval '31 minutes'`);
    const visits = await rows<{ person: string; at: string }>(sql`
      select person_id as person, seen_at as at from agent_board_visits`);
    const toldText = (await listMessages(ctx, bob, { limit: 100 })).find(
      (one) => one.id === id.told,
    )?.text as string;
    expect(toldText).toContain('Aardvark ledger');

    await world.turn();

    // THE ONE RULE, as a table: what each reader has of the ten messages from now on, and whose
    // sessions are their own key's.
    const theirs = only('out', 'back', 'side', 'kept', 'open', 'waits', 'told', 'heard');
    const rest = only('kept', 'open');
    const READS: [string, Caller, Name[], string | null][] = [
      ['its own person', fx.asA, all, null],
      ['an agent of its own person', alice, all, fx.a],
      ['the person whose agent sent or got it', fx.asB, theirs, null],
      ['the agent that sent or got it', bob, theirs, fx.b],
      // Its key neither sent nor got one of them: it has what any agent outside has (DEV-33773).
      ['an agent of the workspace that acts for that person', desk, rest, null],
      ['a member who is in none of it', fx.asAdmin, rest, null],
      ['the agent of such a member', carol, rest, null],
    ];
    const lastOf = (names: Name[]) => newest(names.map((name) => at[id[name]] as string));
    for (const [reader, who, reads, key] of READS) {
      expect(await asked.log(who), `${reader}: log`).toEqual(reads);
      expect(await asked.board(who), `${reader}: board`).toEqual(reads);
      expect(await asked.search(who), `${reader}: search`).toEqual(reads);
      expect(await asked.export(who), `${reader}: export`).toEqual(reads);
      // What still waits is handed to whoever it was written to, and to nobody else.
      const mine = only('back', 'waits').filter(
        (name) => world.waiting[name as 'back' | 'waits'].personId === key,
      );
      expect(await asked.waiting(who), `${reader}: waiting`).toEqual(mine);

      // No count, no order and no time tells of the rest. A talk has as many messages as the reader has
      // of it, its time is that of the newest of them, and the lists hold the talks they have something
      // of, newest first, and no other.
      const has = [...talks].flatMap(([talk, names]) => {
        const read = names.filter((name) => reads.includes(name));
        return read.length > 0 ? [{ talk, read, at: lastOf(read) as string }] : [];
      });
      for (const [talk, names] of talks) {
        const page = await gone(getTalk(ctx, who, { talk }));
        const mine = has.find((one) => one.talk === talk);
        expect(
          page && [page.talk.messages, page.talk.lastAt],
          `${reader}: the talk of ${names[0]}`,
        ).toEqual(mine ? [mine.read.length, mine.at] : null);
      }
      // The export's talks are the same ones, with the same counts.
      const byTalk = (x: { talk: string }, y: { talk: string }) => (x.talk < y.talk ? -1 : 1);
      expect((await asked.exportedTalks(who)).sort(byTalk), `${reader}: exported talks`).toEqual(
        has.map(({ talk, read }) => ({ talk, messages: read.length })).sort(byTalk),
      );
      const board = await getBoard(ctx, who, {});
      // Whether they looked before, and when, is their own visit's to say, and an agent never looks.
      const visit = visits.find((one) => one.person === who.principalId);
      expect(board.looked, `${reader}: looked`).toBe(visit !== undefined);
      if (visit) {
        expect(board.since, `${reader}: since`).toBe(iso(visit.at));
        // Nor does the paragraph say that there was something to tell.
        if (who !== fx.asA) {
          expect(await getBoardBrief(ctx, who), `${reader}: paragraph`).toMatchObject({
            state: 'none',
            text: [],
            messages: 0,
          });
        }
      }
      const listed = [board.needs, board.waiting, board.between, board.inside].flatMap((list) =>
        list.data.map((one) => one.id),
      );
      const order = has.toSorted((x, y) => (x.at < y.at ? 1 : -1)).map((one) => one.talk);
      expect(listed, `${reader}: lists`).toEqual(order);
      expect(
        [board.needs.count, board.waiting.count, board.between.count + board.inside.count],
        `${reader}: counts`,
      ).toEqual([0, 0, order.length]);

      // A job counts every message for its own person, and for everybody else what every member reads.
      const ofJob = [
        {
          job: a.jobId,
          owner: fx.a,
          names: all.filter((name) => name !== 'open'),
          notes: only('inside', 'kept'),
        },
        {
          job: g.jobId,
          owner: fx.b,
          names: only('out', 'back', 'side', 'open', 'waits'),
          notes: only(),
        },
      ];
      for (const { job, owner, names, notes } of ofJob) {
        const own = owner === who.principalId || owner === who.ownerPrincipalId;
        const counted = own ? names : names.filter((name) => rest.includes(name));
        const page = await gone(getJob(ctx, who, job));
        expect(
          page && [page.messages, page.notes, page.job.lastAt],
          `${reader}: the job of ${job === a.jobId ? 'the session' : "Bob's agent"}`,
        ).toEqual(
          counted.length > 0
            ? [
                counted.length,
                counted.filter((name) => notes.includes(name)).length,
                lastOf(counted),
              ]
            : null,
        );
        // Its list has the talks they have something of, each under every job that the talk itself names.
        const under = [];
        for (const one of order) {
          if ((await getTalk(ctx, who, { talk: one })).talk.jobs.includes(job)) under.push(one);
        }
        expect(
          page?.talks.data.map((one) => one.id),
          `${reader}: the talks of ${job === a.jobId ? 'the session' : "Bob's agent"}`,
        ).toEqual(under);
      }
      // The export has the jobs the board has, as it has them, and counts no other. In none of its files is
      // a word of a message they do not have, nor the task or the address of the session: but in the notice
      // that was handed to Bob's agent, which he keeps as it was.
      const held = await asked.exportedJobs(who);
      const pages = await Promise.all(
        [a, world.a2, g, world.g2].map((one) => gone(getJob(ctx, who, one.jobId))),
      );
      expect(
        held.lines.map(({ id: job, label, now, lastAt }) => ({ id: job, label, now, lastAt })),
        `${reader}: exported jobs`,
      ).toEqual(
        pages
          .flatMap((page) => (page ? [page.job] : []))
          .map(({ id: job, label, now, lastAt }) => ({ id: job, label, now, lastAt }))
          .sort((x, y) => (x.id < y.id ? -1 : 1)),
      );
      expect(held.counts, `${reader}: export counts`).toEqual({
        agentTalks: has.length,
        agentJobs: held.lines.length,
      });
      const secrets = [
        ...all.filter((name) => !reads.includes(name)).map((name) => WORDS[name]),
        ...(who === fx.asA || who === alice ? [] : ['Aardvark', 'kinkajou', a.address]),
      ];
      // As JSON has it: the notice quotes the task.
      const words = held.words.replaceAll(JSON.stringify(toldText).slice(1, -1), '');
      for (const one of secrets) expect(words, `${reader}: ${one}`).not.toContain(one);
    }

    // Who was written to keeps the message, and reads whose agent wrote it: not where that one is.
    const [handed] = (await takeMessages(ctx, bob, g.address)).filter((one) => one.id === id.waits);
    expect(handed?.show?.replace(TEAMMATE_NOTE_MEANS, '')).toMatch(
      /^<onebrain-message from="[^"(]*'s agent">The numbat still waits<\/onebrain-message>$/,
    );
    expect(handed?.show).toContain(TEAMMATE_NOTE_MEANS);
    expect(handed?.show).not.toContain(a.address);
    const [logged] = (await listMessages(ctx, bob, { limit: 100 })).filter(
      (one) => one.id === id.waits,
    );
    expect(logged).toMatchObject({ from: null, fromWho: fx.asA.displayName, to: g.address });

    // THE SUMMARIES. What a model wrote for everybody rested on these messages: it is closed for
    // everybody but the session's own person, who keeps the name of their own job.
    for (const [reader, who] of READS) {
      expect(await finds(who, 'kinkajou'), reader).toEqual(
        who === fx.asA || who === alice ? [a.jobId] : [],
      );
    }
    // And all three are written anew. What is written for everybody rests on what everybody may read:
    // the model is handed no word of the rest, and neither the task nor the address of the session.
    await tick();
    expect(sentJobs()).toEqual(expect.arrayContaining([a.jobId, g.jobId]));
    expect(sentTalks()).toContain(pair);
    const hidden = [
      ...NAMES.filter((name) => !rest.includes(name)).map((name) => WORDS[name]),
      'Aardvark',
      'kinkajou',
      a.address,
    ];
    for (const [job, word] of [
      [a, WORDS.kept],
      [g, WORDS.open],
    ] as const) {
      await describeJob(job, jobAnswer({ label: `Desk ${word}`, now: 'Feeds the cassowary' }));
      expect(lastRequest(), word).toContain(word);
      for (const one of hidden) expect(lastRequest(), `${word}: ${one}`).not.toContain(one);
    }
    // The sentence of the talk is for who has every message of it: its two people.
    await summarize(pair, talkAnswer({ title: 'The echidna talk goes on' }));
    for (const [reader, who, reads] of READS) {
      expect((await finds(who, 'cassowary')).sort(), reader).toEqual([a.jobId, g.jobId].sort());
      const whole = reads.includes('out');
      expect(await finds(who, 'echidna'), reader).toEqual(whole ? [pair] : []);
      const page = await gone(getTalk(ctx, who, { talk: pair }));
      expect(page?.talk.title ?? null, reader).toBe(whole ? 'The echidna talk goes on' : null);
    }
  });

  it('takes along a message whose send was not committed yet when it turned', async () => {
    const world = await around();
    const { a, g, partner } = world;
    const [counted, commit] = [gate(), gate()];
    // Counted, so it holds the lock of the audit event, and not committed: the turn cannot read it yet.
    const sending = say(partner, g, 'The axolotl came in between', {
      minutesAgo: 0,
      counted: async () => {
        counted.resolve();
        await commit.promise;
      },
    });
    await counted.promise;
    const turning = world.turn();
    await waitsFor(1, 'agent_sessions');
    commit.resolve();
    const late = await sending;
    await turning;
    expect(
      await rows(sql`
        select m.audience_id as message, k.audience_id as talk
          from agent_messages m join agent_talks k on k.id = m.talk_id where m.id = ${late}`),
    ).toEqual([{ message: a.personId, talk: a.personId }]);
    // In the same talk as the session's own messages, which is why it goes with them.
    expect(await talkOf(late)).toBe(world.pair);
    const read = async (who: Caller) =>
      (await listMessages(ctx, who, { limit: 100 })).map((one) => one.id).includes(late);
    expect([await read(fx.asA), await read(fx.asB), await read(fx.asAdmin)]).toEqual([
      true,
      true,
      false,
    ]);
  });

  // A report of several files makes one notice about all who changed any of them (DEV-33603). It is
  // stored with one of them, and the others stand in its text alone, each with a file of its own.
  it('empties the one notice of a report in which it changed another file than the one it is stored with', async () => {
    const world = await around();
    const { a, a2, g } = world;
    const repo = 'acme-app';
    const [one, two] = ['src/heron.ts', 'src/ibis.ts'];
    await touchFile(ctx, alice, { session: a.address, repo, path: one, branch: 'narwhal-branch' });
    await touchFile(ctx, alice, { session: a2.address, repo, path: two });
    expect(await touchFile(ctx, bob, { session: g.address, repo, path: one, also: [two] })).toBe(2);
    const read = async () =>
      (await listMessages(ctx, bob, { limit: 100 })).filter(
        ({ kind, to, id }) => kind === 'notice' && to === g.address && id !== world.id.told,
      );
    const [told, ...more] = await read();
    expect(more).toEqual([]);
    expect(told?.text).toContain(`1 of them by ${a.address}`);
    expect(told?.text).toContain('narwhal-branch');
    expect(
      await row(sql`select about_id as about from agent_messages where id = ${told?.id as string}`),
    ).toEqual({ about: a2.id });

    await world.turn();
    expect(await read()).toEqual([{ ...told, text: null }]);
    // Whom it is stored with keeps its own: that one names the reporter alone.
    const kept = (await listMessages(ctx, alice, { limit: 100 })).find(
      ({ kind, to }) => kind === 'notice' && to === a2.address,
    );
    expect(kept?.text).toContain(`${two} in ${repo} was also changed by ${g.address}`);
  });

  // forget_agent_notices (426-agent-overlaps.sql): a summary that is for a job's own person alone goes
  // where that job is read by others than the own agents of the session that turned. A team agent
  // reads the summary of a job of its own key, and is none of them.
  it('takes what the job of a team agent said of a notice that names it, and leaves that of its person’s own agent', async () => {
    const repo = 'acme-app';
    const [one, two, three] = ['src/heron.ts', 'src/ibis.ts', 'src/kiwi.ts'];
    // Bob's session, which turns, a job of his own agent, and one of the team agent that acts for him.
    const s = await session(bob, { task: 'Aardvark ledger' });
    const [own, mine] = [await session(bob, { task: 'Zebra desk' }), await session(desk)];
    const [g, g2] = [await session(alice), await session(alice)];
    await touchFile(ctx, bob, { session: s.address, repo, path: one, branch: 'narwhal-branch' });
    // Each report names the session beside the one its notice is stored with: the newest change.
    await touchFile(ctx, desk, { session: mine.address, repo, path: two });
    expect(await touchFile(ctx, alice, { session: g.address, repo, path: one, also: [two] })).toBe(
      2,
    );
    await touchFile(ctx, bob, { session: own.address, repo, path: three });
    expect(
      await touchFile(ctx, alice, { session: g2.address, repo, path: one, also: [three] }),
    ).toBe(2);
    const naming = () =>
      rows<{ about: string; text: boolean }>(sql`
        select about_id as about, text_enc is not null as text from agent_messages
         where kind = 'notice' and to_id in (${g.id}, ${g2.id}) and about_id in (${mine.id}, ${own.id})
         order by created_at`);
    expect(await naming()).toEqual([
      { about: mine.id, text: true },
      { about: own.id, text: true },
    ]);
    // What a model wrote about the two jobs, for their own person alone.
    await rows(sql`
      update agent_jobs set summary_enc = '\\x00', now_enc = '\\x00', summary_open = false, summarized_at = now()
       where id in (${mine.jobId}, ${own.jobId})`);
    const written = () =>
      rows<{ id: string; summary: boolean; now: boolean }>(sql`
        select id, summary_enc is not null as summary, now_enc is not null as now from agent_jobs
         where id in (${mine.jobId}, ${own.jobId}) order by id = ${own.jobId}`);
    expect(await written()).toEqual([
      { id: mine.jobId, summary: true, now: true },
      { id: own.jobId, summary: true, now: true },
    ]);
    // A name too, for the team agent's job, and no time yet for when its words were written: a row from
    // before that column, which the deploy has not come to (JOB_WRITTEN_AT in packages/db/src/migrate.ts).
    await rows(sql`
      update agent_jobs set label_enc = '\\x00', title_enc = '\\x00', written_at = null where id = ${mine.jobId}`);
    const words = () =>
      row<{ named: boolean; at: boolean; told: boolean }>(sql`
        select num_nulls(j.label_enc, j.title_enc) = 0 as named, j.written_at = j.summarized_at as at,
               agent_job_told(j, null) and agent_job_told(j, timestamptz '2000-01-01') as told
          from agent_jobs j where j.id = ${mine.jobId}`);
    const wordsAt = await row<{ at: string }>(
      sql`select summarized_at::text as at from agent_jobs where id = ${mine.jobId}`,
    );

    await putSession(ctx, bob, {
      harness: 'claude-code',
      session: s.client,
      state: 'working',
      private: true,
    });
    expect(await naming()).toEqual([
      { about: mine.id, text: false },
      { about: own.id, text: false },
    ]);
    expect(await written()).toEqual([
      { id: mine.jobId, summary: false, now: false },
      { id: own.jobId, summary: true, now: true },
    ]);
    // No rule is on, so nothing is closed to anybody, as before there was such a time. The name stays
    // and is told, and its time is the one that the job was due by until this statement moved that.
    expect(await words()).toEqual({ named: true, at: false, told: true });
    expect(
      await row(sql`select written_at::text as at from agent_jobs where id = ${mine.jobId}`),
    ).toEqual(wordsAt);
  });

  // DEV-33773, DEV-34938: the same statement makes those jobs due by the time of their summary. While a
  // rule is on, a team agent is shown what was written about a job of its own key only when it was
  // written since that rule (`told` in board-rows.ts), and the time its words were written at says so.
  // The name of such a job can rest on the text that went, which quoted the task of a session that the
  // team agent no longer sees: so its words are closed to it here, also those written since the rule,
  // until the model has written them anew from what it reads now. No time from before a rule is moved
  // to one since.
  it('makes the job of a team agent due for such a notice, and closes its words to it while a rule is on', async () => {
    const repo = 'acme-app';
    const [one, two, three] = ['src/heron.ts', 'src/ibis.ts', 'src/kiwi.ts'];
    const s = await session(bob, { task: 'Aardvark ledger' });
    // Two jobs of the team agent: one that was written about before the rule, and one after it.
    const [old, fresh] = [await session(desk), await session(desk)];
    const [g, g2] = [await session(alice), await session(alice)];
    await touchFile(ctx, bob, { session: s.address, repo, path: one, branch: 'narwhal-branch' });
    await touchFile(ctx, desk, { session: old.address, repo, path: two });
    expect(await touchFile(ctx, alice, { session: g.address, repo, path: one, also: [two] })).toBe(
      2,
    );
    await touchFile(ctx, desk, { session: fresh.address, repo, path: three });
    expect(
      await touchFile(ctx, alice, { session: g2.address, repo, path: one, also: [three] }),
    ).toBe(2);
    await rule();
    try {
      // The rule is on for two hours. One summary is three hours old, the other one.
      await rows(
        sql`update access_rules set activated_at = now() - interval '2 hours' where state = 'active'`,
      );
      await rows(sql`
        update agent_jobs
           set label_enc = '\\x00', title_enc = '\\x00', summary_enc = '\\x00', now_enc = '\\x00',
               summary_open = false,
               summarized_at = now() - case when id = ${old.jobId} then interval '3 hours' else interval '1 hour' end,
               written_at = now() - case when id = ${old.jobId} then interval '3 hours' else interval '1 hour' end
         where id in (${old.jobId}, ${fresh.jobId})`);
      const jobs = () =>
        rows<{
          at: string;
          written: string;
          sinceRule: boolean;
          due: boolean;
          waits: boolean;
          named: boolean;
          said: boolean;
        }>(sql`
          select j.summarized_at::text as at, j.written_at::text as written,
                 j.written_at >= r.since and agent_job_told(j, r.since) as "sinceRule",
                 j.summarized_at <= now() - interval '30 minutes' as due, j.unsummarized > 0 as waits,
                 num_nulls(j.label_enc, j.title_enc) = 0 as named,
                 num_nonnulls(j.summary_enc, j.now_enc) > 0 as said
            from agent_jobs j
                 cross join (select max(activated_at) as since from access_rules where state = 'active') r
           where j.id in (${old.jobId}, ${fresh.jobId}) order by j.id = ${fresh.jobId}`);
      const before = await jobs();
      expect(before.map(({ sinceRule }) => sinceRule)).toEqual([false, true]);

      await putSession(ctx, bob, {
        harness: 'claude-code',
        session: s.client,
        state: 'working',
        private: true,
      });
      // What both said of the notice is gone and both are due, with their names. The words of the old
      // one still have a time from before the rule, and those of the other one have one now too: its
      // name is as old as the text that went.
      const after = await jobs();
      expect(after.map(({ at, written, ...job }) => job)).toEqual([
        { sinceRule: false, due: true, waits: true, named: true, said: false },
        { sinceRule: false, due: true, waits: true, named: true, said: false },
      ]);
      // Closed while a rule is on, this one or the next. Once none is on they are told as before it
      // (DEV-35522): `free`.
      expect(
        await rows(sql`
          select j.written_at < now() - interval '900 years' as closed, agent_job_told(j, r.since) as told,
                 agent_job_told(j, null) as free
            from agent_jobs j
                 cross join (select max(activated_at) as since from access_rules where state = 'active') r
           where j.id in (${old.jobId}, ${fresh.jobId})`),
      ).toEqual([
        { closed: true, told: false, free: true },
        { closed: true, told: false, free: true },
      ]);
      // Another time to be due by than before, each: a summary that a model is writing just now is not saved.
      expect(after.filter(({ at }, i) => at === before[i]?.at)).toEqual([]);
    } finally {
      await rows(
        sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
      );
    }
  });

  // Its own message, and one of another session of its job into a talk that goes with it.
  it.each([
    ['its own message', 'a', 'a session of this message turned private'],
    ['a message into a talk that went with it', 'partner', 'the talk of this message was closed'],
  ] as const)(
    'refuses %s that was placed for everybody before it turned, and counted after',
    async (_, from, why) => {
      const world = await around();
      const stored = () => rows(sql`select count(*)::int as n from agent_messages`);
      const before = await stored();
      const [placed, count] = [gate(), gate()];
      const refused = say(world[from], world.g, 'The axolotl was on its way', {
        minutesAgo: 0,
        placed: async () => {
          placed.resolve();
          await count.promise;
        },
      }).then(
        () => null,
        (error: unknown) => error,
      );
      await placed.promise;
      await world.turn();
      count.resolve();
      const error = await refused;
      expect(String((error as { cause?: unknown } | null)?.cause ?? error)).toContain(why);
      // As a transaction that Postgres rolled back: the API answers that it was busy, and to send again.
      expect(busyError(error)).toMatchObject({ code: 'busy' });
      expect(await stored()).toEqual(before);
    },
  );

  // Everything takes a message's row first, then its sender's lock, then the lock of the audit event. A
  // session turns with all of its sub-agents, and one that ends as well writes in their name: each of the
  // two waited for Postgres to end one side of a ring (40P01).
  it('waits for a sub-agent that is sending, when it turns and ends in one call', async () => {
    const world = await around();
    const { a, a2, helper, g } = world;
    const question = await ask(g, helper, 'Is the axolotl fed?', { minutesAgo: 1 });
    // Its person's own agent asked it too: that one still sees it once it has turned.
    const own = await ask(a2, helper, 'Is the axolotl washed?', { minutesAgo: 1 });
    // Whoever asked was private for a while: the talk stays with their person.
    for (const shut of [true, false]) {
      await putSession(ctx, bob, {
        harness: 'claude-code',
        session: g.client,
        state: 'working',
        private: shut,
      });
    }
    const [placed, count] = [gate(), gate()];
    const sending = say(helper, a, 'The pangolin is on its way', {
      placed: async () => {
        placed.resolve();
        await count.promise;
      },
    });
    await placed.promise;
    const turning = world.turn('ended');
    await waitsFor(1, '');
    count.resolve();
    const [late] = await Promise.all([sending, turning]);
    // The call that ends the sub-agent turned it: Bob's agent saw it until then, and is told nothing of
    // what is Alice's own agents' now (DEV-36091). Her own agent is told that it ended.
    expect(
      await rows(sql`
        select m.kind, m.reply_to as "to", m.audience_id as audience from agent_messages m
         where m.id = ${late} or m.reply_to in (${question}, ${own}) order by m.kind`),
    ).toEqual([
      { kind: 'note', to: null, audience: a.personId },
      { kind: 'notice', to: own, audience: a.personId },
    ]);
  });

  it('waits for a message of a sub-agent that is being judged, before it holds up the workspace', async () => {
    const world = await around();
    const { a, helper } = world;
    // In a talk that the session itself is not in.
    const id = await say(helper, await session(bob), 'The axolotl is judged now');
    const [locked, judge] = [gate(), gate()];
    // As judgeNext does (allowed.ts), and settle with the question that a message answers.
    const judging = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from agent_messages where id = ${id} for no key update`);
      locked.resolve();
      await judge.promise;
      await tx.execute(sql`update agent_messages set access_checked_at = now() where id = ${id}`);
    });
    await locked.promise;
    const turning = world.turn();
    await waitsFor(1, '');
    judge.resolve();
    await Promise.all([judging, turning]);
    expect(
      await rows(sql`select audience_id as audience from agent_messages where id = ${id}`),
    ).toEqual([{ audience: a.personId }]);
  });

  // A receipt marks many rows in one statement, and a turn takes many too: in the order of their ids,
  // both, and the turn all of them at once. Else each had one that the other waited for (40P01).
  describe('and a receipt of its messages', () => {
    /** What `turning` and a receipt do, that wait for each other's rows once `hold` lets go. */
    const both = async (world: World, ids: string[], hold: ReturnType<typeof sql>) => {
      const [held, letGo] = [gate(), gate()];
      const holding = fx.admin.transaction(async (tx) => {
        await tx.execute(hold);
        held.resolve();
        await letGo.promise;
      });
      await held.promise;
      const turning = world.turn();
      await waitsFor(1, '');
      const receiving = receivedMessages(ctx, bob, { session: world.g.address, ids });
      await waitsFor(2, '');
      letGo.resolve();
      const [marked] = await Promise.all([receiving, turning, holding]);
      expect(marked.toSorted()).toEqual(ids.toSorted());
      return rows(sql`
        select state, audience_id as audience, text_enc is null as gone from agent_messages
         where id = any (${`{${ids.join(',')}}`}::uuid[]) order by id`);
    };
    const first = '00000000-0000-4000-8000-000000000000';
    const last = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

    it('take them in one order, whichever was written first', async () => {
      const world = await around();
      const { a, g } = world;
      await say(a, g, 'The axolotl eats', { id: last });
      await say(a, g, 'The axolotl sleeps', { id: first });
      // The turn waits for the first one, and has it before the receipt.
      const one = sql`select 1 from agent_messages where id = ${first} for no key update`;
      const mine = { state: 'delivered', audience: a.personId, gone: false };
      expect(await both(world, [first, last], one)).toEqual([mine, mine]);
    });

    it('do so too with a notice that names it and is stored with another session', async () => {
      const world = await around();
      const { a, a2, g } = world;
      const file = { repo: 'acme-app', path: 'src/lake.ts' };
      for (const { by, address } of [a, a2, g]) {
        await touchFile(ctx, by, { ...file, session: address, branch: 'main' });
      }
      const notice = await row<{ id: string }>(sql`
        select id from agent_messages where kind = 'notice' and to_id = ${g.id} and about_id = ${a2.id}`);
      await say(a, g, 'The axolotl sleeps', { id: last });
      // The turn has the message, and waits before it comes to the notice.
      const audit = sql`select pg_advisory_xact_lock(hashtextextended('audit:' || ${fx.kenso}::text, 0))`;
      expect(await both(world, [notice.id, last], audit)).toEqual([
        { state: 'delivered', audience: fx.kenso, gone: true },
        { state: 'delivered', audience: a.personId, gone: false },
      ]);
    });
  });

  // A person's own words are for the people of their talk, whichever session gets them: one that stands
  // for an agent that ended was never in that talk, and may be private (readersOf, person.ts).
  it.each([
    ["refuses an agent's message to a session that turned before it was counted", false],
    ["counts a person's own words to such a session: they are in a talk it was never in", true],
  ] as const)('%s', async (_, byPerson) => {
    const world = await around();
    const { g, other, pair } = world;
    const [placed, count] = [gate(), gate()];
    const sending = say(g, other, 'The axolotl was on its way', {
      minutesAgo: 0,
      byPerson,
      placed: async () => {
        placed.resolve();
        await count.promise;
      },
    }).then(
      (id) => id,
      (error: unknown) => busyError(error)?.code,
    );
    await placed.promise;
    await putSession(ctx, alice, {
      harness: 'claude-code',
      session: other.client,
      state: 'working',
      private: true,
    });
    count.resolve();
    const sent = await sending;
    if (!byPerson) return expect(sent).toBe('busy');
    // In the talk of the two jobs, which that session never wrote or got anything in: it stays open.
    expect(await talkOf(sent as string)).toBe(pair);
    const logged = (await listMessages(ctx, fx.asAdmin, { limit: 100 })).map((one) => one.id);
    expect(logged).toContain(sent);
  });

  // DEV-34212: words of a person that an agent did not get stand in the talk for whoever wrote them.
  it('leaves the words that an agent did not get with their writer, who can send them again', async () => {
    const world = await around();
    const { a, partner, g, pair, id } = world;
    await rule();
    // As the check of the board leaves them: judged since the rule, and no rule covers one.
    const judged = async () => {
      await rows(sql`
        update agent_messages set access_checked_at = clock_timestamp(), access_keys = null
         where state in ('ready', 'delivered')`);
      await rows(
        sql`update agent_talks set access_checked_at = clock_timestamp(), access_keys = null`,
      );
    };
    await judged();
    const check = () => checkMessages(worker, null, fx.kenso);
    const text = 'The axolotl waits for Friday';
    // Bob is in the talk, the admin is not. No model can be asked, so the words of both are held back. The
    // admin first: the copy for Bob's own agent gets there unjudged, which closes the talk to the others.
    const theirs = await answerTalk(ctx, fx.asAdmin, {
      talk: pair,
      text: 'The pangolin waits too',
    });
    const his = await answerTalk(ctx, fx.asB, { talk: pair, text });
    expect([his.sent, his.checking, theirs.sent, theirs.checking]).toEqual([1, 2, 0, 3]);
    await rows(
      sql`update agent_messages set created_at = created_at - interval '1 minute' where state = 'checking'`,
    );
    expect(await check()).toMatchObject({ delivered: 0, refused: 5 });
    await judged();
    const answersOf = async (who: Caller) =>
      (await gone(getTalk(ctx, who, { talk: pair })))?.answers?.map(({ text: words, missing }) => [
        words ?? null,
        missing.map(({ agent }) => agent).sort(),
      ]);
    const missed = [a.id, partner.id].sort();
    expect(await answersOf(fx.asB)).toEqual([[null, missed]]);
    expect(await answersOf(fx.asAdmin)).toEqual([
      ['The pangolin waits too', [...missed, g.id].sort()],
    ]);

    await world.turn();

    // Bob keeps the talk and what became of his words, without the address of the session that turned.
    expect(await answersOf(fx.asB)).toEqual([[null, missed]]);
    const page = await getTalk(ctx, fx.asB, { talk: pair });
    expect(page.agents.map((one) => one.id)).not.toContain(a.id);
    expect(JSON.stringify(page)).not.toContain(a.address);
    // Nothing that arrived was the admin's, so the talk is gone for them. Their own words stay in the log.
    expect(await answersOf(fx.asAdmin)).toBeUndefined();
    const logOf = async (who: Caller) =>
      JSON.stringify(await listMessages(ctx, who, { limit: 100 }));
    expect(await logOf(fx.asAdmin)).toContain('The pangolin waits too');
    // Of the one's words nobody else hears, nor of the other's: not on the page, in a search or the export.
    for (const who of [fx.asA, alice, carol, fx.asAdmin]) {
      expect((await answersOf(who)) ?? []).toEqual([]);
      const found = await searchMessages(ctx, who, { q: 'pangolin', limit: 9 });
      expect(found.found.talks.data).toEqual([]);
    }
    // (Carol acts for the admin, and reads what that person wrote.)
    for (const who of [fx.asB, fx.asA, alice]) expect(await logOf(who)).not.toContain('pangolin');
    for (const who of [fx.asAdmin, carol]) expect(await logOf(who)).not.toContain('axolotl');

    // Again: to the session that turned nobody else's words go, and the page says no more than of one that
    // ended. The other one can still get them, in the talk as it is now: for its own people alone.
    const again = (agent: string) => answerTalk(ctx, fx.asB, { talk: pair, text, agents: [agent] });
    await expect(again(a.id)).rejects.toMatchObject({ extra: { reason: 'ended' } });
    expect(await again(partner.id)).toMatchObject({ sent: 0, checking: 1 });
    await expect(
      answerTalk(ctx, fx.asAdmin, {
        talk: pair,
        text: 'The pangolin waits too',
        agents: [partner.id],
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    // The rule goes, and the check lets them through.
    await rows(
      sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
    );
    expect(await check()).toMatchObject({ delivered: 1, refused: 0 });
    expect(
      await rows(sql`
        select distinct m.audience_id as audience from agent_messages m
         where m.talk_id = ${pair} and m.by_person and m.state in ('ready', 'delivered')`),
    ).toEqual([{ audience: a.personId }]);
    for (const [who, has] of [
      [fx.asA, true],
      [fx.asB, true],
      [fx.asAdmin, false],
      [carol, false],
    ] as const) {
      expect((await logOf(who)).includes('axolotl')).toBe(has);
      expect((await logOf(who)).includes(id.side)).toBe(has);
    }
  });

  // DEV-33778: a job's line waits for the sentence of a talk that went on. It is written for everybody, so
  // when it comes may tell nobody of a talk that it will not tell of.
  it("lets no job's line wait for a talk that the line may not tell of", async () => {
    const world = await around();
    const { a, a2, g, g2, pair } = world;
    const helper = await session(bob, { inside: g.client, agent: 'helper' });
    await world.turn();
    for (const job of [g, a2]) await describeJob(job, jobAnswer());
    /** Half an hour later: what goes out this minute of these two jobs. */
    const due = async () => {
      await rows(sql`
        update agent_jobs set summarized_at = now() - interval '31 minutes' where summarized_at > '2000-01-01'`);
      await rows(sql`update agent_messages set created_at = created_at - interval '3 minutes'`);
      await tick();
      return sentJobs().filter((job) => [g.jobId, a2.jobId].includes(job));
    };
    await rows(sql`update agent_talks set unsummarized = 0`);
    await say(helper, g, 'All of it is green');
    expect(await due()).toEqual([g.jobId]);
    // The talk with the session goes on: who is in none of it sees Bob's job come as before.
    await say(g, a, 'And another wombat');
    expect(await rows(sql`select unsummarized from agent_talks where id = ${pair}`)).toEqual([
      { unsummarized: 1 },
    ]);
    expect(await due()).toEqual([g.jobId]);
    // One that everybody reads is waited for, and so is a hidden one by a job that only its person reads.
    await say(g, g2, 'The okapi count is up');
    await say(a, a2, 'And another bilby');
    expect(await due()).toEqual([]);
  });
});
