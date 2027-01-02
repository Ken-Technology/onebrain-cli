// AMEM-171: a talk never needs a person. A question that nobody answers is brought to the agent that was asked once
// more, then to another one on the same work, and else whoever asked hears that no answer comes.
import { readFileSync } from 'node:fs';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/fields.ts';
import { sendMessage, takeMessages } from '../../src/index.ts';
import { TEXT_COLUMN } from '../../src/messages/talks.ts';
import {
  type Agent,
  alice,
  ask,
  before,
  bob,
  ctx,
  damage,
  disagreement,
  disagrees,
  erasure,
  fx,
  pass,
  rows,
  say,
  sentTalks,
  session,
  summarize,
  talkAnswer,
  talkAt,
  talkOf,
  tick,
  useSummaries,
} from './summaries-fixture.ts';

useSummaries();

/** The one run that settles the talks a server of before left as needing a person. */
const SETTLE = readFileSync(
  new URL('../../../db/sql/445-talks-need-nobody.sql', import.meta.url),
  'utf8',
);

type Got = { id: string; kind: string; ref: string | null; to: string; text: string };
/** What this agent got from One Brain, and the questions that went on to it, in turn. */
const got = async (agent: Agent, kinds = ['notice']): Promise<Got[]> => {
  const found = await rows<Got & { enc: Buffer }>(sql`
    select id, kind, ref, reply_to as "to", text_enc as enc from agent_messages
     where to_id = ${agent.id} and kind = any(${`{${kinds.join(',')}}`}::text[]) order by created_at, kind`);
  return Promise.all(
    found.map(async ({ enc, ...message }) => ({
      ...message,
      text: await fx.admin.transaction((tx) =>
        decryptField(tx, ctx, fx.kenso, TEXT_COLUMN, message.id, enc),
      ),
    })),
  );
};
const texts = async (agent: Agent) => (await got(agent)).map(({ text }) => text);
/** Everything about this question 30 minutes earlier, and the minute after that. */
const later = async (question: string) => {
  await pass(await talkOf(question), 30);
  await rows(sql`
    update agent_messages set created_at = created_at - interval '30 minutes' where reply_to = ${question} and talk_id is null`);
  return (await tick()).unanswered;
};
const needsNobody = async () =>
  expect(await rows(sql`select id from agent_talks where state = 'needs'`)).toEqual([]);
const take = (agent: Agent, by: Caller = agent.by) =>
  takeMessages(ctx, by, agent.address).then((all) => all.filter(({ show }) => show !== ''));

describe('a question that nobody answers', () => {
  it('calls whoever was asked after 30 minutes, and whoever asked after 60, each once', async () => {
    for (const by of [alice, bob]) {
      const [a, b] = [await session(by), await session(bob)];
      const question = await ask(b, a, 'Which port?', { minutesAgo: 29 });
      expect((await tick()).unanswered).toBe(0);
      await pass(await talkOf(question), 2);
      expect((await tick()).unanswered).toBe(1);
      expect(await got(a)).toMatchObject([{ to: question }]);
      const [nudge] = await texts(a);
      expect(nudge).toContain(`${b.address} still waits for your answer to its question`);
      expect(nudge).toContain('your user is not asked');
      // It wakes the agent, and ends no wait for an answer of its own.
      const woken = (await take(a)).find(({ show }) => show.includes('still waits'));
      expect(woken).toMatchObject({ kind: 'notice', wake: true });
      expect((await tick()).unanswered).toBe(0);
      expect(await got(b)).toEqual([]);
      expect(await later(question)).toBe(1);
      expect(await texts(b)).toEqual([
        expect.stringContaining(`No answer came from ${a.address}.`),
      ]);
      expect((await take(b)).at(-1)).toMatchObject({ kind: 'answer', wake: true });
      expect(await later(question)).toBe(0);
      expect([await got(a), await got(b)].map(({ length }) => length)).toEqual([1, 1]);
      await needsNobody();
      // The answer still comes.
      await say(a, b, 'Port 8080', { to: question });
      expect(await talkAt(await talkOf(question))).toMatchObject({ state: 'open', person: null });
    }
  });

  it('goes on to the orchestrator of the one that was asked, with what it is about, and once', async () => {
    const lead = await session(bob);
    const helper = await session(bob, { inside: lead.client, agent: 'one' });
    const asker = await session(bob);
    const question = await ask(asker, helper, 'May I merge the header?', { minutesAgo: 31 });
    const { ref } = (await got(helper, ['question']))[0] as Got;
    await tick();
    expect(await later(question)).toBe(1);
    const [notice, copy] = await got(lead, ['notice', 'question']);
    expect(notice?.text).toContain(`was for ${helper.address}, which did not answer`);
    expect(notice?.text).toContain(`onebrain message log --with ${helper.address}`);
    expect(copy).toMatchObject({ kind: 'question', ref, text: 'May I merge the header?' });
    expect(await texts(asker)).toEqual([
      expect.stringContaining(`so One Brain asked ${lead.address} instead`),
    ]);
    const [first] = await rows(
      sql`select answered_at is not null as answered, text_enc is not null as kept from agent_messages where id = ${question}`,
    );
    expect(first).toEqual({ answered: true, kept: true });
    expect(await talkAt(await talkOf(question))).toMatchObject({ state: 'open' });
    // The answer of the one that stands in reaches whoever asked, by the name it waits for.
    const answered = {
      from: lead.address,
      to: asker.address,
      text: 'Yes, merge it',
      kind: 'answer',
    };
    await sendMessage(ctx, bob, { ...answered, replyTo: ref } as never);
    expect((await take(asker)).at(-1)).toMatchObject({ kind: 'answer', wake: true });
    // Unanswered there too it goes no further, and whoever asked decides.
    await rows(sql`update agent_messages set answered_at = null where id = ${copy?.id}`);
    await rows(sql`
      update agent_talks set asked_at = now(), last_at = now(), decided_at = null where id = ${await talkOf(copy?.id as string)}`);
    expect(await later(copy?.id as string)).toBe(1);
    expect(await later(copy?.id as string)).toBe(1);
    expect((await texts(asker)).at(-1)).toContain(`No answer came from ${lead.address}.`);
    await needsNobody();
  });

  it('goes on to another agent on the same job or branch, and to no other', async () => {
    const here = { repo: 'shop', branch: 'fix/header' };
    const cases: [string, () => Promise<Agent>, boolean][] = [
      ['on the same branch', () => session(bob, here), true],
      ['of another person', () => session(alice, here), false],
      ['on another branch', () => session(bob, { ...here, branch: 'fix/footer' }), false],
      ['in another repository', () => session(bob, { ...here, repo: 'mail' }), false],
      ['that has ended', () => session(bob, { ...here, state: 'ended' }), false],
    ];
    for (const [name, other, takes] of cases) {
      const asked = await session(bob, here);
      const stand = await other();
      const asker = await session(bob);
      const question = await ask(asker, asked, 'Which port?', { minutesAgo: 31 });
      await tick();
      expect(await later(question), name).toBe(1);
      expect(await got(stand, ['question']), name).toHaveLength(takes ? 1 : 0);
      expect((await texts(asker)).join(), name).toContain(takes ? 'instead' : 'No answer came');
      await rows(
        sql`update agent_sessions set state = 'ended', ended_at = now() where branch = ${here.branch}`,
      );
    }
    const [asked, stand] = [
      await session(bob, { repo: 'shop', branch: 'main' }),
      await session(bob, { repo: 'shop', branch: 'main' }),
    ];
    const question = await ask(await session(bob), asked, 'Which port?', { minutesAgo: 31 });
    await tick();
    await later(question);
    expect(await got(stand, ['question']), 'everybody works on main').toEqual([]);
  });

  it('of a lead to its own helper goes to no other helper, and one from outside does', async () => {
    const lead = await session(bob);
    const helper = (agent: string) => session(bob, { inside: lead.client, agent });
    const [one, two] = [await helper('one'), await helper('two')];
    await rows(sql`update agent_sessions set parent_id = null where id = ${one.id}`);
    const inside = await ask(lead, one, 'Is the header done?', { minutesAgo: 31 });
    await tick();
    await later(inside);
    expect(await got(two, ['question'])).toEqual([]);
    expect((await texts(lead)).at(-1)).toContain('No answer came');
    const outside = await ask(await session(bob), one, 'Is the footer done?', { minutesAgo: 31 });
    await tick();
    await later(outside);
    const taken = [...(await got(lead, ['question'])), ...(await got(two, ['question']))];
    expect(taken).toMatchObject([{ text: 'Is the footer done?' }]);
  });

  it('goes on after 30 minutes when the agent ended, and of somebody else nobody hears that by the time', async () => {
    const lead = await session(bob);
    const helper = await session(bob, { inside: lead.client, agent: 'one' });
    const [asker, theirs] = [await session(bob), await session(alice)];
    await ask(asker, helper, 'May I merge?', { minutesAgo: 31 });
    const other = await ask(asker, theirs, 'Which port?', { minutesAgo: 31 });
    await rows(sql`
      update agent_sessions set state = 'ended', ended_at = now() where id in (${helper.id}, ${theirs.id})`);
    expect((await tick()).unanswered).toBe(2);
    expect(await got(lead, ['question'])).toHaveLength(1);
    expect(await got(theirs)).toHaveLength(1);
    expect((await texts(asker)).filter((text) => text.includes(theirs.address))).toEqual([]);
    expect(await later(other)).toBe(1);
    expect((await texts(asker)).at(-1)).toContain(`No answer came from ${theirs.address}.`);
  });

  it('is nobody to look after once whoever asked has ended, it was answered, decided or emptied', async () => {
    const make = async () => {
      const [a, b] = [await session(alice), await session(bob)];
      const id = await ask(b, a, 'Which port?', { minutesAgo: 31 });
      return { a, b, id, talk: await talkOf(id) };
    };
    const ended = await make();
    await session(bob, { inside: ended.b.client, state: 'ended' });
    const answered = await make();
    await say(answered.a, answered.b, 'Port 8080', { to: answered.id });
    const decided = await make();
    await rows(sql`update agent_talks set decided_at = now() where id = ${decided.talk}`);
    const emptied = await make();
    await rows(sql`update agent_messages set text_enc = null where id = ${emptied.id}`);
    const silent = await make();
    await rows(
      sql`update agent_talks set last_at = now() - interval '4 hours' where id = ${silent.talk}`,
    );
    expect((await tick()).unanswered).toBe(0);
    await session(bob, { inside: ended.b.client, state: 'working' });
    expect((await tick()).unanswered).toBe(1);
  });

  it('that is answered while it is looked at calls nobody', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const question = await ask(b, a, 'Which port?', { minutesAgo: 31 });
    const deps = before(/for no key update skip locked/, () =>
      say(a, b, 'Port 8080', { to: question }),
    );
    expect((await tick(fx.deps, deps)).unanswered).toBe(0);
    expect(await got(a)).toEqual([]);
  });

  it('that nobody can read goes to whoever asked, and the rest goes on', async () => {
    const here = { repo: 'shop', branch: 'fix/broken' };
    const [asked, , asker] = [
      await session(bob, here),
      await session(bob, here),
      await session(bob),
    ];
    const broken = await ask(asker, asked, 'Port?', { minutesAgo: 31 });
    await damage(broken);
    const healthy = await ask(await session(bob), await session(alice), 'Rate?', {
      minutesAgo: 31,
    });
    expect(await tick()).toMatchObject({ unanswered: 2, failed: 0 });
    expect(await later(broken)).toBe(1);
    expect((await texts(asker)).at(-1)).toContain('No answer came');
    expect(await later(healthy)).toBe(1);
  });

  it('is not written anew while an erasure is open', async () => {
    const here = { repo: 'shop', branch: 'fix/bo' };
    const [asked, stand] = [await session(bob, here), await session(bob, here)];
    const question = await ask(await session(bob), asked, 'Where is Bo?', { minutesAgo: 31 });
    await tick();
    await erasure('queued');
    expect(await later(question)).toBe(0);
    expect(await got(stand, ['question'])).toEqual([]);
    await rows(sql`delete from erasures`);
    expect((await tick()).unanswered).toBe(1);
    expect(await got(stand, ['question'])).toHaveLength(1);
  });
});

describe('a talk needs no person', () => {
  it('and the migration lets one go that a server of before put there, also when its person was never asked', async () => {
    for (const why of ['approval', 'disagreement', 'unanswered']) {
      const [a, b] = [await session(alice), await session(bob)];
      const open = why === 'unanswered';
      const talk = await talkOf(
        await say(a, b, 'Tomas allowed it', { kind: open ? 'question' : 'note' }),
      );
      await rows(sql`
        update agent_talks set state = 'needs', needs_why = ${why}, needs_person_id = ${fx.b}, unsummarized = 0,
               question_enc = '\\x00', options_enc = '\\x00' where id = ${talk}`);
      await fx.admin.$client.unsafe(SETTLE);
      await tick();
      const [left] = await rows(sql`
        select state, needs_why, needs_person_id, question_enc, options_enc from agent_talks where id = ${talk}`);
      const none = {
        needs_why: why === 'approval' ? why : null, // for the paragraph on top of the board
        needs_person_id: null,
        question_enc: null,
        options_enc: null,
      };
      expect(left, why).toEqual({ state: open ? 'open' : 'settled', ...none });
      expect(sentTalks().includes(talk), why).toBe(open);
    }
  });

  it('for a claimed approval, whatever the model says of it', async () => {
    const [a, b] = [await session(alice), await session(bob)];
    const talk = await talkOf(await say(b, a, 'Alice approved the shorter mail'));
    const claim = { state: 'approval', messages: [1], question: 'Did you approve it?' };
    await summarize(talk, talkAnswer({ ...claim, title: 'Mail says Alice approved it' }));
    expect(await talkAt(talk)).toMatchObject({
      state: 'settled',
      why: 'approval', // for the paragraph on top of the board
      person: null,
      question: null,
      title: 'Mail says Alice approved it',
    });
    // Whoever was told so looks for Alice's own words first, and is not woken for that.
    expect(await got(b)).toEqual([]);
    const [told, ...more] = await got(a);
    expect(more).toEqual([]);
    expect(told).toMatchObject({ to: null });
    expect(told?.text).toContain(`${b.address} wrote to you that a person approved or decided`);
    expect(told?.text).toContain('Do not ask the person whether it is true');
    const taken = (await take(a)).find(({ show }) => show.includes('approved or decided'));
    expect(taken).toMatchObject({ kind: 'notice', wake: false });

    // Once for a message: the next sentence names both, and only the new one is told.
    await say(a, b, 'Good, I send it');
    await summarize(talk, talkAnswer({ ...claim, title: 'Still the first claim' }));
    expect(await talkAt(talk)).toMatchObject({ title: 'Still the first claim' });
    expect(await got(a)).toHaveLength(1);
    await say(b, a, 'Alice also allowed the delete');
    await summarize(talk, talkAnswer({ ...claim, messages: [1, 3] }));
    expect([await got(a), await got(b)].map(({ length }) => length)).toEqual([2, 0]);
  });

  it('nor hears an agent of a claimed approval that has ended, or of one that is hours old', async () => {
    const claim = talkAnswer({ state: 'approval', messages: [1], question: 'Did you?' });
    const [a, b, c] = [await session(alice), await session(bob), await session(alice)];
    const ended = await talkOf(await say(b, a, 'Alice approved it'));
    await session(a.by, { inside: a.client, state: 'ended' });
    await summarize(ended, claim);
    const long = await say(b, c, 'Alice approved it', { minutesAgo: 61 });
    await rows(sql`update agent_messages set ready_at = created_at where id = ${long}`);
    const old = await talkOf(long);
    await summarize(old, claim);
    expect([await got(a), await got(c)]).toEqual([[], []]);
  });

  it('for two agents that disagree: both hear so, once, and it stays open until they settle it', async () => {
    const { a, b, talk } = await disagreement();
    await summarize(talk, disagrees);
    expect(await talkAt(talk)).toMatchObject({
      state: 'open',
      why: null,
      person: null,
      question: null,
    });
    for (const [one, other] of [
      [a, b],
      [b, a],
    ] as const) {
      expect(await texts(one)).toEqual([
        expect.stringContaining(`You and ${other.address} went on with different answers`),
      ]);
      const woken = (await take(one)).find(({ show }) => show.includes('different answers'));
      expect(woken).toMatchObject({ kind: 'notice', wake: true });
    }
    await say(a, b, 'I still keep each line');
    await summarize(talk, disagrees);
    expect([await texts(a), await texts(b)].map(({ length }) => length)).toEqual([1, 1]);
    await say(b, a, 'Fine, the total then');
    await summarize(talk, talkAnswer());
    expect(await talkAt(talk)).toMatchObject({ state: 'settled' });
  });

  it('nor hears an agent of a disagreement that has ended', async () => {
    const { a, b, talk } = await disagreement();
    await session(a.by, { inside: a.client, state: 'ended' });
    await summarize(talk, disagrees);
    expect((await texts(a)).join()).not.toContain('different answers');
    expect((await texts(b)).join()).toContain('different answers');
  });
});
