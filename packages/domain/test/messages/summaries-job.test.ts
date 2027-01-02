// DEV-33779: the name of a job, how it stands and what was settled in it, and who may read that.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { getJob, renewJobWords, searchMessages, sendMessage } from '../../src/messages/index.ts';
import { addRule } from '../access-rules/helpers.ts';
import { costOf, PAGES_READ } from '../helpers.ts';
import { recordingDb } from '../loop/helpers.ts';
import {
  alice,
  ask,
  bob,
  ctx,
  damage,
  describeJob,
  erasure,
  finds,
  fx,
  jobAnswer,
  jobAt,
  judge,
  lastRequest,
  pass,
  readsTalk,
  row,
  rows,
  rule,
  say,
  sentJobs,
  sentTalks,
  session,
  settle,
  summarize,
  talkAnswer,
  talkOf,
  tick,
  useSummaries,
  whileAsked,
  worker,
} from './summaries-fixture.ts';

useSummaries();

describe('a few sentences for a job', () => {
  it('its name, how it stands and what its talks settled, linked', async () => {
    const lead = await session(alice, { task: "Invoices in the customer's currency" });
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    const second = await session(alice, { inside: lead.client, agent: 'two' });
    const other = await session(bob);
    const talk = await talkOf(await say(lead, other, 'I take port 8080'));
    await summarize(talk, talkAnswer({ title: 'Invoices take port 8080', detail: null }));
    const unsaid = await talkOf(await ask(second, lead, 'Which rate do I take?'));
    await say(helper, lead, 'The PDF is done, 14 tests green');
    await say(lead, helper, 'Good');
    await describeJob(
      lead,
      jobAnswer({ summary: 'The PDF is done. [It has port 8080](T1), says T7.' }),
    );
    expect(lastRequest()).toBe(`<task>Invoices in the customer's currency</task>
<talk n="T1" state="settled">I take port 8080</talk>
<talk n="T2" state="open">Which rate do I take?</talk>
<note from="a helper">The PDF is done, 14 tests green</note>
<note from="the lead">Good</note>`);
    expect(await jobAt(lead)).toEqual({
      label: 'Invoices',
      title: 'Invoices in the customer currency',
      now: 'Fixing the last red test',
      summary: [
        { text: 'The PDF is done. ' },
        { text: 'It has port 8080', talk },
        { text: ', says T7.' },
      ],
      messages: 4,
      open: true,
      unsummarized: 0,
      tries: 0,
    });
    expect(unsaid).not.toBe(talk);
    for (const words of ['currency', 'PDF', 'red', 'invoices']) {
      expect(await finds(fx.asB, words), words).toContain(lead.jobId);
    }

    await say(helper, lead, 'All green');
    await rows(
      sql`update agent_jobs set summarized_at = now() - interval '31 minutes' where id = ${lead.jobId}`,
    );
    await describeJob(lead, jobAnswer({ label: 'Money', title: 'Else', now: 'Done' }));
    expect(await jobAt(lead)).toMatchObject({
      label: 'Invoices',
      title: 'Invoices in the customer currency',
      now: 'Done',
      messages: 5,
    });
    expect(await finds(fx.asB, 'money')).not.toContain(lead.jobId);
    // With a name, the talk with another job is told by its sentence: the name cannot rest on it.
    expect(lastRequest()).toContain('<talk n="T1" state="settled">Invoices take port 8080</talk>');
  });

  it('for everybody, from open messages alone', async () => {
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    const hidden = await session(alice, { private: true, parent: lead.address });
    await say(helper, lead, 'The PDF is done');
    await say(hidden, lead, 'Ana earns more');
    await ask(hidden, lead, 'Shall Ben earn more?');
    await say(helper, lead, 'Only for Bob', { keys: [randomUUID()] });
    await describeJob(lead, jobAnswer());
    expect(lastRequest()).toBe('<note from="a helper">The PDF is done</note>');
    expect(await jobAt(lead)).toMatchObject({ open: true, messages: 1, unsummarized: 0 });
    const read = await withPrincipal(ctx.db, fx.asB, (tx) =>
      tx.execute(sql`select summary_open, open_messages from agent_jobs where id = ${lead.jobId}`),
    );
    expect(read.map((found) => ({ ...found }))).toEqual([{ summary_open: true, open_messages: 1 }]);
  });

  it('leaves out the task of a private session', async () => {
    const lead = await session(alice, { private: true, task: 'Merger with Acme' });
    const open = await session(alice, { parent: lead.address });
    const helper = await session(alice, { inside: open.client, agent: 'one' });
    await say(helper, open, 'The PDF is done');
    await describeJob(lead, jobAnswer());
    expect(await jobAt(lead)).toMatchObject({ open: true });
    expect(lastRequest()).not.toContain('Acme');
  });

  it('for its own person alone, until something open is in it', async () => {
    const lead = await session(alice, { private: true, task: 'Salaries' });
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await say(helper, lead, 'Ana earns more');
    await describeJob(lead, jobAnswer({ label: 'Ana salary', now: 'Reads the table' }));
    expect(lastRequest()).toContain('<task>Salaries</task>');
    expect(await jobAt(lead)).toMatchObject({ open: false, label: 'Ana salary', messages: 1 });
    expect(await finds(fx.asA, 'salary')).toContain(lead.jobId);
    expect(await finds(fx.asB, 'salary')).not.toContain(lead.jobId);

    const open = await session(alice, { parent: lead.address });
    const helped = await session(alice, { inside: open.client, agent: 'one' });
    await say(helped, open, 'The build is green');
    await rows(
      sql`update agent_jobs set summarized_at = now() - interval '31 minutes' where id = ${lead.jobId}`,
    );
    await describeJob(lead, jobAnswer({ label: 'Build', title: 'Build of the app' }));
    expect(lastRequest()).toBe('<note from="a helper">The build is green</note>');
    expect(await jobAt(lead)).toMatchObject({
      open: true,
      label: 'Build',
      title: 'Build of the app',
    });
    expect(await finds(fx.asA, 'salary')).not.toContain(lead.jobId);
    expect(await finds(fx.asB, 'build')).toContain(lead.jobId);
  });

  it('with a rule on, what nobody judged is for its own person', async () => {
    await rule('Salaries');
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await say(helper, lead, 'Ana earns more', { checked: false });
    await describeJob(lead, jobAnswer());
    expect(await jobAt(lead)).toMatchObject({ open: false, messages: 1 });
    // A rule that starts while the model is asked judges first.
    const second = await session(alice);
    await say(await session(alice, { inside: second.client, agent: 'one' }), second, 'Ben too');
    whileAsked(() => rule('More'));
    await describeJob(second, jobAnswer());
    expect(await jobAt(second)).toMatchObject({ label: null, unsummarized: 1 });
  });

  it('with a rule on, only from what was judged by it and is open, in its talks and its notes', async () => {
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    const other = () => session(bob);
    await say(helper, lead, 'An old note');
    await say(lead, await other(), 'An old talk');
    await rule();
    await rows(sql`update agent_jobs set access_checked_at = now() where id = ${lead.jobId}`);
    await say(helper, lead, 'A judged note');
    await say(helper, lead, 'A hidden note', { keys: [randomUUID()] });
    await say(lead, await other(), 'A judged talk');
    await say(lead, await other(), 'A hidden talk', { keys: [randomUUID()] });
    await say(lead, await other(), 'A talk nobody judged', { checked: false });
    await describeJob(lead, jobAnswer());
    expect(await jobAt(lead)).toMatchObject({ open: true });
    expect(lastRequest()).toBe(`<talk n="T1" state="open">A judged talk</talk>
<note from="a helper">A judged note</note>`);
  });

  it('goes without a note, a talk and a task that nobody can read', async () => {
    const lead = await session(alice, { task: 'Invoices' });
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await damage(await say(helper, lead, 'Broken'));
    await damage(await say(lead, await session(bob), 'Broken too'));
    await say(helper, lead, 'The PDF is done');
    await rows(sql`update agent_sessions set task_enc = '\\x00' where id = ${lead.id}`);
    await tick();
    expect(sentJobs()).toContain(lead.jobId);
    await describeJob(lead, jobAnswer());
    expect(lastRequest()).toBe('<note from="a helper">The PDF is done</note>');
    expect(await jobAt(lead)).toMatchObject({ label: 'Invoices', unsummarized: 0 });
    // With nothing left to read there is no call, and it is not sent again.
    const broken = await session(alice);
    const calls = fx.provider.calls.length;
    await damage(
      await say(await session(alice, { inside: broken.client, agent: 'one' }), broken, 'x'),
    );
    await describeJob(broken, jobAnswer());
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await jobAt(broken)).toMatchObject({ unsummarized: 0, label: null });
  });

  it('gets one everybody may read once its messages are judged open', async () => {
    await rule();
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await say(helper, lead, 'The PDF is done', { checked: false });
    await describeJob(lead, jobAnswer());
    expect(await jobAt(lead)).toMatchObject({ open: false, unsummarized: 0 });
    await tick();
    expect(sentJobs()).not.toContain(lead.jobId);
    // Judged later, as the check of a message leaves it. No other message comes.
    await judge([], sql`m.job_id = ${lead.jobId}`);
    await rows(sql`
      update agent_jobs set open_messages = 1, open_notes = 1, access_checked_at = now() where id = ${lead.jobId}`);
    await rows(sql`
      update agent_jobs set last_at = last_at - interval '5 minutes' where id = ${lead.jobId}`);
    await tick();
    expect(sentJobs()).toContain(lead.jobId);
    await describeJob(lead, jobAnswer());
    expect(await jobAt(lead)).toMatchObject({ open: true, messages: 1 });
  });

  describe('once its session turns private', () => {
    it('others neither read its name nor what a job beside it said of it', async () => {
      const lead = await session(alice, { task: 'Ana salary table' });
      const beside = await session(bob, { task: 'Call panel' });
      const helper = await session(alice, { inside: lead.client, agent: 'one' });
      await say(helper, lead, 'Half way');
      const talk = await talkOf(await say(lead, beside, 'Port 8080 is mine'));
      await describeJob(lead, jobAnswer({ label: 'Ana salary' }));
      await describeJob(beside, jobAnswer({ label: 'Call panel' }));
      await summarize(talk, talkAnswer({ title: 'Ana salary takes port 8080' }));
      await say(beside, lead, 'Fine');
      const wait = () =>
        rows(sql`
          update agent_jobs set summarized_at = summarized_at - interval '31 minutes'
           where id in (${lead.jobId}, ${beside.jobId}) and summarized_at > '2000-01-01'`);
      await wait();
      await describeJob(beside, jobAnswer({ now: 'Waits for Ana salary' }));
      expect(await jobAt(beside)).toMatchObject({
        label: 'Call panel',
        now: 'Waits for Ana salary',
      });

      await session(alice, { inside: lead.client, private: true });
      expect(await finds(fx.asB, 'salary')).toEqual([]);
      expect(await jobAt(lead)).toMatchObject({ open: false, label: 'Ana salary' });
      expect(await jobAt(beside)).toMatchObject({ label: 'Call panel', now: null, summary: null });
      // Another job names it by neither its label nor its task.
      const third = await session(bob, { parent: beside.address });
      await summarize(
        await talkOf(await say(third, beside, 'Hm', { kind: 'question' })),
        talkAnswer(),
      );
      await tick();
      expect(sentJobs()).toEqual(expect.arrayContaining([lead.jobId, beside.jobId]));
      await describeJob(beside, jobAnswer({ now: 'Waits for a port' }));
      expect(lastRequest()).not.toContain('Ana');
      expect(await jobAt(beside)).toMatchObject({ label: 'Call panel', now: 'Waits for a port' });
      // What it wrote before went with it, so nothing gives it a name for everybody: its person keeps theirs.
      expect(
        await rows(sql`select open_messages as open from agent_jobs where id = ${lead.jobId}`),
      ).toEqual([{ open: 0 }]);
      expect(await jobAt(lead)).toMatchObject({ open: false, label: 'Ana salary' });
    });

    it('what is written just then is not kept', async () => {
      const lead = await session(alice, { task: 'Ana salary table' });
      await say(await session(alice, { inside: lead.client, agent: 'one' }), lead, 'Half way');
      whileAsked(() => session(alice, { inside: lead.client, private: true }));
      await describeJob(lead, jobAnswer({ label: 'Ana salary' }));
      expect(await jobAt(lead)).toMatchObject({ label: null, open: false });
      expect((await jobAt(lead)).unsummarized).toBeGreaterThan(0);
    });
  });

  // DEV-33784: a helper is a session below the job's top one, here one with a folder of its own. Its task
  // names nothing, but what it wrote is in the summaries: of its job, of the talks it was in, and of the
  // jobs beside it, which tell those talks.
  describe('once a helper of it turns private', () => {
    it('others read and find nothing that was written from its messages, of its job or of one beside it', async () => {
      const lead = await session(alice, { task: 'Invoices' });
      const beside = await session(bob, { task: 'Call panel' });
      const helper = await session(alice, { parent: lead.address });
      expect(helper.jobId).toBe(lead.jobId);
      await say(helper, lead, 'The quokka table is half way');
      const talk = await talkOf(await say(helper, beside, 'The numbat run wants port 8080'));
      await describeJob(lead, jobAnswer({ label: 'Invoices', now: 'Reads the quokka table' }));
      await describeJob(beside, jobAnswer({ label: 'Call panel' }));
      await summarize(talk, talkAnswer({ title: 'The numbat run takes port 8080' }));
      await say(beside, helper, 'Fine');
      await rows(sql`
        update agent_jobs set summarized_at = summarized_at - interval '31 minutes'
         where id in (${lead.jobId}, ${beside.jobId}) and summarized_at > '2000-01-01'`);
      await describeJob(beside, jobAnswer({ now: 'Waits for the numbat run' }));
      expect(await jobAt(lead)).toMatchObject({ open: true, now: 'Reads the quokka table' });
      expect(await jobAt(beside)).toMatchObject({ now: 'Waits for the numbat run' });
      /** What somebody with no agent in any of it finds, by the real search. */
      const found = async (q: string) => {
        const { talks, jobs } = (await searchMessages(ctx, fx.asAdmin, { q, limit: 9 })).found;
        return [...talks.data.map((hit) => hit.talk.id), ...jobs.data.map((hit) => hit.job)];
      };
      expect(await found('quokka')).toEqual([lead.jobId]);
      expect((await found('numbat')).sort()).toEqual([talk, beside.jobId].sort());

      await session(alice, { inside: helper.client, private: true });
      // The same as for the top session of a job: its summary is its person's alone, the sentence of the
      // talk is told to nobody, and the job beside it keeps its name and loses what it said of the talk.
      expect(await jobAt(lead)).toMatchObject({ open: false, label: 'Invoices' });
      expect(await jobAt(beside)).toMatchObject({ label: 'Call panel', now: null, summary: null });
      // Bob's agent is in the talk, so he keeps it, without its sentence. Nobody else has a talk any more:
      // it went with the helper's messages.
      expect(await readsTalk(fx.asB, talk)).toBeNull();
      expect(await readsTalk(fx.asAdmin, talk)).toBeUndefined();
      expect(await finds(fx.asB, 'numbat')).toEqual([]);
      expect(await finds(fx.asB, 'quokka')).toEqual([]);
      for (const q of ['quokka', 'numbat', 'numbat run', 'quokka table'])
        expect(await found(q), q).toEqual([]);
      // Her own person reads her job's summary as before.
      expect(await finds(fx.asA, 'quokka')).toEqual([lead.jobId]);
      // All three are due again.
      await tick();
      expect(sentJobs()).toEqual(expect.arrayContaining([lead.jobId, beside.jobId]));
      expect(sentTalks()).toContain(talk);
    });

    it('that never wrote and was never written to changes nothing', async () => {
      const lead = await session(alice, { task: 'Invoices' });
      const quiet = await session(alice, { parent: lead.address });
      await say(await session(alice, { inside: lead.client, agent: 'one' }), lead, 'Half way');
      await describeJob(lead, jobAnswer({ label: 'Invoices' }));
      const before = await jobAt(lead);
      expect(before).toMatchObject({ open: true, unsummarized: 0 });
      await session(alice, { inside: quiet.client, private: true });
      expect(await jobAt(lead)).toEqual(before);
    });
  });

  it('from before a rule is not opened by a bad answer after it', async () => {
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await say(helper, lead, 'Ana earns more');
    await describeJob(lead, jobAnswer({ label: 'Ana salary' }));
    await rows(sql`
      update agent_jobs set summarized_at = now() - interval '31 minutes' where id = ${lead.jobId}`);
    await say(helper, lead, 'Done');
    // The rule begins while the model is asked.
    whileAsked(() => rule());
    await describeJob(lead, { text: 'no' });
    await rows(sql`update agent_jobs set access_checked_at = now() where id = ${lead.jobId}`);
    fx.deps.provider = () => fx.provider;
    const talk = await talkOf(await say(lead, await session(bob), 'Port 8080'));
    await summarize(talk, talkAnswer());
    expect(lastRequest()).toContain('Jobs in this talk: A job, A job');
  });

  it('is shown again after a rule when nothing in it is hidden, and is written anew beside one that waits', async () => {
    const made = async () => {
      const lead = await session(alice);
      const note = await say(
        await session(alice, { inside: lead.client, agent: 'one' }),
        lead,
        'Half way',
      );
      await describeJob(lead, jobAnswer());
      return { lead, note };
    };
    const [open, hidden, waiting, beside] = [
      await made(),
      await made(),
      await made(),
      await made(),
    ];
    await say(waiting.lead, beside.lead, 'Port 8080');
    await rule();
    const read = async ({ lead }: typeof open) => {
      const { open: isOpen, now } = await jobAt(lead);
      const found = (await finds(fx.asB, 'currency')).includes(lead.jobId);
      return { open: isOpen, now: now !== null, found };
    };
    for (const one of [open, hidden, waiting, beside]) {
      expect(await read(one)).toMatchObject({ found: false });
    }
    await judge([hidden.note], sql`m.id <> ${waiting.note}`);
    expect(await settle()).toMatchObject({ closed: 1, waiting: 1 });
    expect(await read(open)).toEqual({ open: true, now: true, found: true });
    expect(await read(hidden)).toEqual({ open: false, now: true, found: false });
    expect(await read(waiting)).toMatchObject({ found: false });
    // Its summary may name the one that waits.
    expect(await read(beside)).toEqual({ open: true, now: false, found: false });
    await judge([hidden.note]);
    expect(await settle()).toEqual({ closed: 0, opened: 1, waiting: 0 });
    expect(await read(waiting)).toEqual({ open: true, now: true, found: true });
  });

  // DEV-34665: a name stays with the job's own person when everybody else loses it, so it must not rest
  // on what a rule has taken from that person since.
  describe('once a rule covers what somebody else wrote in it', () => {
    const KESTREL = 'The kestrel number is 95000';
    const named = jobAnswer({ label: 'Kestrel', title: 'Works on the kestrel' });
    const gone = { label: null, title: null, now: null, summary: null };

    it('loses the name its own person kept, and gets one from what that person still reads', async () => {
      const lead = await session(bob, { task: 'Count the birds' });
      const sender = await session(alice);
      const note = await say(sender, lead, KESTREL);
      await describeJob(lead, named);
      await describeJob(sender, jobAnswer({ label: 'Kestrel count', title: 'Tells the kestrel' }));
      expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel', title: 'Works on the kestrel' });
      await rule();
      // Until somebody judged it, its two people keep it, and the names that rest on it.
      expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel' });
      await judge([note]);
      await settle();
      expect(await jobAt(lead)).toMatchObject({ ...gone, open: false });
      expect(await finds(fx.asB, 'kestrel')).toEqual([]);
      // Whoever sent it keeps it, and the name of their job.
      expect(await jobAt(sender)).toMatchObject({
        label: 'Kestrel count',
        title: 'Tells the kestrel',
      });
      // Nothing is left to tell of it: no model is asked, and it is not due again.
      const calls = fx.provider.calls.length;
      await describeJob(lead, named);
      expect(fx.provider.calls).toHaveLength(calls);
      expect(await jobAt(lead)).toMatchObject({ ...gone, unsummarized: 0 });
      // What its person still reads names it anew.
      await say(
        await session(bob, { inside: lead.client, agent: 'one' }),
        lead,
        'The build is green',
      );
      await describeJob(lead, jobAnswer({ label: 'Build', title: 'Builds the release' }));
      expect(lastRequest()).toBe('<note from="a helper">The build is green</note>');
      expect(await jobAt(lead)).toMatchObject({ label: 'Build', title: 'Builds the release' });
    });

    it('also when it is judged after its job was settled, and for each job of its talk but its sender', async () => {
      const lead = await session(bob);
      const sender = await session(alice);
      const first = await say(sender, lead, 'Port 8080');
      const late = await say(sender, lead, KESTREL);
      expect(await talkOf(late)).toBe(await talkOf(first));
      await describeJob(lead, named);
      await describeJob(sender, jobAnswer({ label: 'Kestrel count' }));
      await rule();
      // Nobody could tell about the second one: it stays with its two people, and the job is settled.
      await judge([], sql`m.id <> ${late}`);
      await rows(sql`update agent_messages set access_unsure_at = now() where id = ${late}`);
      expect(await settle()).toMatchObject({ waiting: 0 });
      expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel' });
      // Asked again later, it is covered.
      await rows(sql`
        update agent_messages set access_unsure_at = null, access_checked_at = now(), access_keys = array[gen_random_uuid()]
         where id = ${late}`);
      expect(await jobAt(lead)).toMatchObject(gone);
      expect(await jobAt(sender)).toMatchObject({ label: 'Kestrel count' });
      expect(await finds(fx.asB, 'kestrel')).toEqual([]);
    });

    it('a team agent loses the name of its own job, also when its person sent the message by another key', async () => {
      const { id } = await row<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'help desk of names', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      const bot = { ...bob, principalId: id, ownerPrincipalId: null, actsAs: id } as typeof bob;
      const made = async (from: typeof bob) => {
        const lead = await session(bot);
        const note = await say(await session(from), lead, KESTREL);
        await describeJob(lead, named);
        expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel' });
        return { lead, note };
      };
      const [fromAlice, fromBob, own] = [await made(alice), await made(bob), await made(bot)];
      await rule();
      await judge([fromAlice.note, fromBob.note, own.note]);
      await settle();
      expect(await jobAt(fromAlice.lead)).toMatchObject(gone);
      expect(await jobAt(fromBob.lead)).toMatchObject(gone);
      // What its own key sent stays its own.
      expect(await jobAt(own.lead)).toMatchObject({ label: 'Kestrel' });
    });

    // DEV-36091: a notice is One Brain's own words. Under a rule it has the key of whoever it is for, and the
    // person whose agent's report made it counts as its sender (write_agent_notice, 426-agent-overlaps.sql).
    it('tells a job of a notice that a rule covers only where its own reader is still handed that notice', async () => {
      const { id } = await row<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'help desk of notices', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      const bot = { ...bob, principalId: id, ownerPrincipalId: null, actsAs: id } as typeof bob;
      /** A job of `by` and a notice to it about Alice's agent: its own person's agent reported, or Alice's. */
      const made = async (by: Caller, own: boolean) => {
        const lead = await session(by);
        const notice = await say(await session(alice), lead, KESTREL, {
          kind: 'notice',
          checked: false,
        });
        if (own) {
          await rows(
            sql`update agent_messages set from_person_id = ${lead.personId} where id = ${notice}`,
          );
        }
        await describeJob(lead, named);
        return { by, lead, notice };
      };
      const four = async () => [
        await made(bob, true),
        await made(bob, false),
        await made(bot, true),
        await made(bot, false),
      ];
      /** Whether the job has the name a model gave it from the notice, and its reader is handed the notice. */
      const state = async ({ by, lead, notice }: Awaited<ReturnType<typeof made>>) => {
        const handed = await withPrincipal(ctx.db, by, (tx) =>
          tx.execute(sql`select 1 from agent_messages where id = ${notice}`),
        );
        return `${(await jobAt(lead)).label === 'Kestrel' ? 'named' : 'no name'}, ${handed.length === 1 ? 'handed' : 'not handed'}`;
      };
      const states = (jobs: Awaited<ReturnType<typeof four>>) => Promise.all(jobs.map(state));
      const before = await four();
      expect(await states(before)).toEqual(Array(4).fill('named, handed'));
      await rule();
      const under = await four();
      // With the key of its reader. One after somebody else's report is a text of theirs with a key, whoever
      // holds it: a job is told nothing of its talk (agent_talks_in, 428-agent-summaries.sql).
      expect(await states(under)).toEqual([
        'named, handed',
        'no name, handed',
        'named, handed',
        'no name, handed',
      ]);
      await judge([...before, ...under].map(({ notice }) => notice));
      await settle();
      // A person is handed what their own agent's report made, whatever covers it, and their job goes on
      // telling of it. A team agent reads with its own keys, and nobody what somebody else's report made.
      expect(await states(before)).toEqual([
        'named, handed',
        'no name, not handed',
        'no name, not handed',
        'no name, not handed',
      ]);
      expect(await states(under)).toEqual([
        'named, handed',
        'no name, not handed',
        'no name, not handed',
        'no name, not handed',
      ]);
    });

    /** The keys of this message by the next verdict on it: a second rule covers it too, or one in other words. */
    const judged = (note: string, keys: string[]) =>
      rows(sql`
        update agent_messages set access_checked_at = clock_timestamp(), access_keys = ${`{${keys.join(',')}}`}::uuid[]
         where id = ${note}`);

    it('keeps the name that was written since, when another rule covers the same message', async () => {
      const lead = await session(bob);
      const first = await rule();
      const note = await say(await session(alice), lead, KESTREL);
      await say(
        await session(bob, { inside: lead.client, agent: 'one' }),
        lead,
        'The build is green',
      );
      await judged(note, [first]);
      await settle();
      const build = { label: 'Build', title: 'Builds the release' };
      await describeJob(lead, jobAnswer(build));
      expect(lastRequest()).toBe('<note from="a helper">The build is green</note>');
      const written = await jobAt(lead);
      expect(written).toMatchObject({ ...build, unsummarized: 0 });
      // Its person read nothing of that message since the first one, so the name does not rest on it.
      const [second, third] = [randomUUID(), randomUUID()];
      for (const keys of [[first, second], [second, first], [third]]) {
        await judged(note, keys);
        expect([keys.length, await jobAt(lead)]).toEqual([keys.length, written]);
      }
      expect(await finds(fx.asB, 'release')).toContain(lead.jobId);
    });

    it('gets no name from it when its first one was being written as the verdict came', async () => {
      const lead = await session(bob);
      const note = await say(await session(alice), lead, KESTREL);
      const first = await rule();
      whileAsked(() => judged(note, [first]));
      await describeJob(lead, named);
      expect(lastRequest()).toContain(KESTREL);
      expect(await jobAt(lead)).toMatchObject({ ...gone, unsummarized: 1 });
      expect(await finds(fx.asB, 'kestrel')).not.toContain(lead.jobId);
      // It is due, and the next look finds nothing to tell of it: no model is asked.
      const calls = fx.provider.calls.length;
      await describeJob(lead, named);
      expect(fx.provider.calls).toHaveLength(calls);
      expect(await jobAt(lead)).toMatchObject({ ...gone, unsummarized: 0 });
    });

    it('a team agent loses the name that rests on a message whose keys it held until now', async () => {
      const { id } = await row<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'help desk of keys', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      const lead = await session({
        ...bob,
        principalId: id,
        ownerPrincipalId: null,
        actsAs: id,
      } as typeof bob);
      const first = await rule();
      // From another key of its own person: of a talk with somebody else's text that has keys it is told nothing.
      const note = await say(await session(bob), lead, KESTREL, { keys: [first] });
      // Everybody holds the key of a rule that is gone.
      await rows(
        sql`update access_rules set state = 'removed', removed_at = now() where id = ${first}`,
      );
      await describeJob(lead, named);
      expect(lastRequest()).toContain(KESTREL);
      expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel', open: false });
      await judged(note, [first, await rule()]);
      expect(await jobAt(lead)).toMatchObject(gone);
    });

    // DEV-35522: "it had keys before, so nothing rests on it" holds for a person's job, which is told nothing of a
    // talk with somebody else's text under a key. A team agent that held the first keys went on reading it.
    it('a team agent loses the name that rests on somebody else’s message whose first keys it held', async () => {
      const { id } = await row<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'help desk of first keys', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      const bot = { ...bob, principalId: id, ownerPrincipalId: null, actsAs: id } as typeof bob;
      const lead = await session(bot, { task: 'Count the birds' });
      const note = await say(await session(alice), lead, KESTREL);
      await describeJob(lead, named);
      expect(lastRequest()).toContain(KESTREL);
      // No route puts an agent into a rule (checkAudience in access-rules/rules.ts): by hand.
      const admits = async (rule: string) => {
        await rows(sql`
          update access_rules set principal_ids = principal_ids || ${id}::uuid where id = ${rule}`);
        return rule;
      };
      // The first rule admits its person and the agent: both go on reading the message, and the name stays.
      const first = await admits(await rule());
      await judged(note, [first]);
      expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel', title: 'Works on the kestrel' });
      // So does it under a second one that admits them too.
      const second = await admits(await rule('Bonuses'));
      await judged(note, [first, second]);
      expect(await jobAt(lead)).toMatchObject({ label: 'Kestrel', title: 'Works on the kestrel' });
      expect(await finds(fx.asB, 'kestrel')).toContain(lead.jobId);
      // The third admits neither. Its person reads the message no more, and nothing of the job tells them of it.
      const third = await addRule(
        { db: fx.admin, keys: fx.keys },
        { workspaceId: fx.kenso, sentence: 'Pay', principalIds: [fx.a] },
      );
      await judged(note, [first, second, third]);
      expect(await jobAt(lead)).toMatchObject({ ...gone, unsummarized: 1 });
      expect(await finds(fx.asB, 'kestrel')).not.toContain(lead.jobId);
    });

    // DEV-36092: why the name of a team agent's job goes with every new set of keys that the agent does not
    // hold, also when it holds none of the keys from before. Those it can have held while the name stood: a
    // rule's people change, and nothing says when, on the rule or on the job. So "it held neither the old
    // keys nor the new, and the name rests on nothing of the message" cannot be told from the rows, and
    // this verdict is the one thing that takes such a name away.
    it('a team agent loses the name that rests on a message whose key it held, and lost since', async () => {
      const { id } = await row<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'help desk of lost keys', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      const bot = { ...bob, principalId: id, ownerPrincipalId: null, actsAs: id } as typeof bob;
      const lead = await session(bot, { task: 'Count the birds' });
      const note = await say(await session(alice), lead, KESTREL);
      await describeJob(lead, named);
      expect(lastRequest()).toContain(KESTREL);
      // The rule admits the agent, by hand as above: it goes on reading the message, and the name stays.
      const first = await rule();
      await rows(sql`
        update access_rules set principal_ids = principal_ids || ${id}::uuid where id = ${first}`);
      await judged(note, [first]);
      const written = await jobAt(lead);
      expect(written).toMatchObject({ label: 'Kestrel', title: 'Works on the kestrel' });
      // The rule's people change, as changeAudience writes it: the agent reads the message no more, and the
      // job is as it was, name and all.
      await rows(sql`
        update access_rules set principal_ids = array_remove(principal_ids, ${id}::uuid) where id = ${first}`);
      expect(await jobAt(lead)).toEqual(written);
      // A second rule covers the message too. The agent holds neither the key it had nor the new one.
      const second = await addRule(
        { db: fx.admin, keys: fx.keys },
        { workspaceId: fx.kenso, sentence: 'Pay', principalIds: [fx.a] },
      );
      await judged(note, [first, second]);
      expect(await jobAt(lead)).toMatchObject({ ...gone, unsummarized: 1 });
      expect(await finds(fx.asB, 'kestrel')).not.toContain(lead.jobId);
    });
  });

  it('is found to wait by one message, however many it has, also with statistics from before the rule', async () => {
    // 20 jobs with 200 notes each, one after the other, so that a job's notes are on many pages.
    await rows(sql`
      with s as (
        insert into agent_sessions (workspace_id, address, principal_id, person_id, id, root_id, job_id, harness, client_session)
        select ${fx.kenso}, 'job' || i, ${alice.principalId}, ${fx.a}, md5(i::text)::uuid, md5(i::text)::uuid, md5(i::text)::uuid, 'codex', 'many' || i
          from generate_series(1, 20) i returning id)
      insert into agent_jobs (id, workspace_id, person_id, messages, notes) select id, ${fx.kenso}, ${fx.a}, 200, 200 from s`);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, job_id, audience_id, text_enc)
      select ${fx.kenso}, 'note', 'delivered', job, ${fx.a}, job, ${fx.a}, job, ${fx.kenso}, null
        from generate_series(1, 200) n cross join lateral (select md5(i::text)::uuid as job from generate_series(1, 20) i where n > 0) j`);
    await rows(sql`vacuum analyze agent_messages`);
    await rows(sql`vacuum analyze agent_jobs`);
    await rows(sql`
      update agent_messages set text_enc = '\\x00' where job_id in (select md5(i::text)::uuid from generate_series(1, 20) i)`);
    await rows(sql`vacuum full agent_messages`);
    await rule();
    // Those of the tests before this one are settled.
    await rows(sql`update agent_jobs set access_checked_at = now() where notes <> 200`);
    const pages = await fx.worker.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
      const waiting = await tx.execute(sql`select 1 from agent_jobs_unsettled() where waits`);
      expect(waiting).toHaveLength(20);
      return (await costOf(tx, 'select * from agent_jobs_unsettled()')).pages;
    });
    // It was 60. With every note read it was 10,287.
    expect(pages).toBeLessThan(300);
  });

  it('takes a new name once a rule began after the old one, a bad answer in between or not', async () => {
    for (const bad of [false, true]) {
      const lead = await session(alice);
      const helper = await session(alice, { inside: lead.client, agent: 'one' });
      await say(helper, lead, 'Ana earns more');
      await describeJob(lead, jobAnswer({ label: 'Ana salary' }));
      const waited = () =>
        rows(sql`
          update agent_jobs set summarized_at = summarized_at - interval '31 minutes' where id = ${lead.jobId}`);
      await waited();
      await rule('Salaries');
      // The old message was judged again and is hidden now. What comes next is open.
      await rows(sql`
        update agent_messages set access_keys = array[gen_random_uuid()], access_checked_at = now()
         where job_id = ${lead.jobId}`);
      await rows(sql`
        update agent_jobs set open_messages = 0, access_checked_at = now() where id = ${lead.jobId}`);
      await say(helper, lead, 'The build is green');
      if (bad) {
        await describeJob(lead, jobAnswer({ label: '' }));
        expect(await jobAt(lead)).toMatchObject({ label: 'Ana salary', open: false, tries: 1 });
        // The rule is older than the bad answer, and the wait after that answer is over.
        await rows(sql`
          update access_rules set activated_at = activated_at - interval '1 hour' where state = 'active'`);
        await waited();
      }
      await describeJob(lead, jobAnswer({ label: 'Build' }));
      expect(await jobAt(lead), String(bad)).toMatchObject({ label: 'Build', open: true });
      expect(lastRequest()).toBe('<note from="a helper">The build is green</note>');
      await rows(sql`
        update access_rules set state = 'removed', removed_at = now() where state = 'active'`);
    }
  });

  // DEV-33773, DEV-34938: while a rule is on, a team agent is shown what was written about a job of its
  // own key only when it was written since that rule (`told` in board-rows.ts). The time the words were
  // written at says so, and a bad answer writes none: so it moves the time the job is due by alone, and
  // the job waits half an hour, as every job does.
  it('leaves the words of a team agent’s job from before a rule their time after a bad answer, and waits half an hour as any job', async () => {
    const team = await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', 'help desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
    const desk = {
      ...bob,
      principalId: team.id,
      ownerPrincipalId: null,
      actsAs: team.id,
    } as Caller;
    /** A job of the team agent's own key with a summary, half an hour ago, and one message since. */
    const made = async () => {
      const lead = await session(desk);
      const helper = await session(desk, { inside: lead.client, agent: 'one' });
      await say(helper, lead, 'The gate is shut');
      await describeJob(lead, jobAnswer({ label: 'Gate' }));
      await waited(lead);
      await say(helper, lead, 'Done');
      return lead;
    };
    const waited = (lead: { jobId: string }) =>
      rows(sql`
        update agent_jobs set summarized_at = summarized_at - interval '31 minutes' where id = ${lead.jobId}`);
    /**
     * `since`: whether its words have a time since the newest rule, null without one. `told`: whether the
     * team agent is told them (agent_job_told). `due`: asked again by the next minute.
     */
    const at = (lead: { jobId: string }) =>
      row<{
        written: string | null;
        since: boolean | null;
        told: boolean;
        due: boolean;
        tries: number;
        left: number;
      }>(sql`
        select j.written_at::text as written, j.written_at >= r.since as since,
               agent_job_told(j, r.since) as told,
               j.summarized_at <= now() - interval '30 minutes' as due, j.tries, j.unsummarized as left
          from agent_jobs j
               cross join (select max(activated_at) as since from access_rules
                            where workspace_id = ${fx.kenso} and state = 'active') r
         where j.id = ${lead.jobId}`);
    /** Whether the team agent is shown the model's name of the job on its page, and finds the job by it. */
    const shown = async (lead: { jobId: string }, name: string) => {
      const { job } = await getJob(ctx, desk, lead.jobId);
      const { found } = await searchMessages(ctx, desk, { q: name, limit: 9 });
      return {
        named: job.label === name && job.now !== null,
        found: found.jobs.data.some(({ job: id }) => id === lead.jobId),
      };
    };
    const bad = { text: 'no' };

    // With no rule, as ever: the job waits half an hour after a bad answer, and its words stay.
    const lead = await made();
    const first = await at(lead);
    await describeJob(lead, bad);
    expect(await at(lead)).toMatchObject({
      since: null,
      told: true,
      due: false,
      tries: 1,
      left: 1,
    });
    expect(await shown(lead, 'Gate')).toEqual({ named: true, found: true });

    // A rule begins. The name is from before it, and stays so after a bad answer: the words keep the
    // time they were written at, the agent is shown none of them, and the job waits half an hour.
    await waited(lead);
    await rule();
    expect(await shown(lead, 'Gate')).toEqual({ named: false, found: false });
    await describeJob(lead, bad);
    const after = await at(lead);
    expect(after).toMatchObject({ since: false, told: false, due: false, tries: 2, left: 1 });
    expect(after.written).toBe(first.written);
    expect(await jobAt(lead)).toMatchObject({ label: 'Gate' });
    expect(await shown(lead, 'Gate')).toEqual({ named: false, found: false });
    // The third in a row, half an hour later, gives it up until its next message.
    await waited(lead);
    await describeJob(lead, bad);
    expect(await at(lead)).toMatchObject({ since: false, told: false, tries: 0, left: 0 });
    expect((await at(lead)).written).toBe(first.written);
    expect(await shown(lead, 'Gate')).toEqual({ named: false, found: false });
    // And a good one is written, with a new name and a time since the rule.
    await say(await session(desk, { inside: lead.client, agent: 'two' }), lead, 'Open at nine');
    await waited(lead);
    await describeJob(lead, jobAnswer({ label: 'Nine' }));
    expect(await at(lead)).toMatchObject({
      since: true,
      told: true,
      due: false,
      tries: 0,
      left: 0,
    });
    expect(await jobAt(lead)).toMatchObject({ label: 'Nine' });
    expect(await shown(lead, 'Nine')).toEqual({ named: true, found: true });
    // One without any words about it has nothing to show: it waits half an hour, as before.
    const unnamed = await session(desk);
    await say(await session(desk, { inside: unnamed.client, agent: 'one' }), unnamed, 'Hello');
    await describeJob(unnamed, bad);
    expect(await at(unnamed)).toMatchObject({ written: null, due: false, tries: 1, left: 1 });
    await rows(
      sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
    );

    // A rule that is being switched on while the model is asked: it has its time before it is there to
    // be read, and holds the lock of the rules until then (activateRule). The bad answer that comes in
    // meanwhile gives the words no newer time, whichever of the two is written first.
    const raced = await made();
    let asked = () => {};
    const isAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    whileAsked(async () => asked());
    let tried: Promise<void> = Promise.resolve();
    await fx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`access-rules:${fx.kenso}`}, 0))`,
      );
      await tx.execute(sql`
        insert into access_rules (workspace_id, sentence_enc, state, created_by, activated_at)
        values (${fx.kenso}, '\\x00', 'active', ${fx.adminId}, clock_timestamp())`);
      tried = describeJob(raced, bad);
      await isAsked;
      await sleep(300);
    });
    await tried;
    expect(await at(raced)).toMatchObject({
      since: false,
      told: false,
      due: false,
      tries: 1,
      left: 1,
    });
    expect(await shown(raced, 'Gate')).toEqual({ named: false, found: false });
    await rows(
      sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
    );
  });

  // DEV-35522: words are closed to a team agent only while a rule is on (hide_agent_names). Closed
  // under a rule, they stayed closed once that rule was removed: the agent went without the name until
  // a model had written a new one, and that write renamed the job for its person too. With no rule on
  // nothing is different for anybody, as before there was a time of the words.
  it('tells a team agent the words that were closed under a rule once no rule is on, and the next write keeps the name', async () => {
    const team = await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', 'gate desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
    const desk = {
      ...bob,
      principalId: team.id,
      ownerPrincipalId: null,
      actsAs: team.id,
    } as Caller;
    /** Whether a reader is shown `name` as the model's name of the job, and finds the job by it. */
    const shown = async (by: Caller, lead: { jobId: string }, name: string) => {
      const { job } = await getJob(ctx, by, lead.jobId);
      const { found } = await searchMessages(ctx, by, { q: name, limit: 9 });
      return {
        named: job.label === name && job.now !== null,
        found: found.jobs.data.some(({ job: id }) => id === lead.jobId),
      };
    };
    const [told, untold] = [
      { named: true, found: true },
      { named: false, found: false },
    ];
    const lead = await session(desk);
    await say(await session(desk, { inside: lead.client, agent: 'one' }), lead, 'The gate is shut');
    await rule();
    try {
      await describeJob(lead, jobAnswer({ label: 'Gate' }));
      expect(await shown(desk, lead, 'Gate')).toEqual(told);
      // Its session turns private under the rule: the words are closed to the agent, and the job is due.
      await session(desk, { inside: lead.client, private: true });
      expect(await shown(desk, lead, 'Gate')).toEqual(untold);
      expect(await shown(bob, lead, 'Gate')).toEqual(told);
      expect((await jobAt(lead)).unsummarized).toBeGreaterThan(0);
    } finally {
      await rows(
        sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
      );
    }
    // The rule is gone: the agent is told the name as before that rule.
    expect(await shown(desk, lead, 'Gate')).toEqual(told);
    // And the write that is due keeps it, for the agent and for its person.
    await describeJob(lead, jobAnswer({ label: 'Latch', now: 'Opens at nine' }));
    expect(await jobAt(lead)).toMatchObject({
      label: 'Gate',
      now: 'Opens at nine',
      unsummarized: 0,
    });
    expect(await shown(desk, lead, 'Gate')).toEqual(told);
    expect(await shown(bob, lead, 'Gate')).toEqual(told);
    expect(await shown(bob, lead, 'Latch')).toEqual(untold);
  });

  // DEV-34938: a write that knows the newest rule gives its words a time since that rule, also when its
  // read began a moment before the rule got its time: else a quiet job would go without its name for good.
  it('gives the words of a write under a rule a time since that rule, and none to a job that loses them', async () => {
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await say(helper, lead, 'Ana earns more');
    await rule();
    try {
      // The rule has a time a minute from now: the read that sees it began before that.
      await rows(sql`
        update access_rules set activated_at = now() + interval '1 minute' where state = 'active'`);
      await describeJob(lead, jobAnswer({ label: 'Pay' }));
      const [written] = await rows<{ since: boolean; told: boolean }>(sql`
        select j.written_at >= r.since as since, agent_job_told(j, r.since) as told
          from agent_jobs j
               cross join (select max(activated_at) as since from access_rules where state = 'active') r
         where j.id = ${lead.jobId}`);
      expect(written).toEqual({ since: true, told: true });
      expect(await jobAt(lead)).toMatchObject({ label: 'Pay' });
    } finally {
      await rows(
        sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
      );
    }
  });

  // DEV-34938: after a new rule a team agent is told none of the words of a job of its own key, and a
  // quiet job would go without its name until its next message.
  it('makes a job of a team agent’s own key with words from before the newest rule due once, and no other job', async () => {
    const team = await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', 'front desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
    const desk = {
      ...bob,
      principalId: team.id,
      ownerPrincipalId: null,
      actsAs: team.id,
    } as Caller;
    /** A job with a message that nobody judged, and words about it for its own reader alone. */
    const named = async (by: Caller, label: string) => {
      const lead = await session(by);
      const helper = await session(by, { inside: lead.client, agent: 'one' });
      await say(helper, lead, 'The gate is shut', { checked: false });
      await describeJob(lead, jobAnswer({ label }));
      return lead;
    };
    /** `asked`: its time is the newest rule's, so it is due when that is half an hour old. */
    const at = (lead: { jobId: string }) =>
      row<{ left: number; tries: number; told: boolean; asked: boolean; open: boolean }>(sql`
        select j.unsummarized as left, j.tries, agent_job_told(j, r.since) as told,
               j.summarized_at = r.since as asked, j.summary_open as open
          from agent_jobs j
               cross join (select max(activated_at) as since from access_rules
                            where workspace_id = ${fx.kenso} and state = 'active') r
         where j.id = ${lead.jobId}`);
    const waited = (lead: { jobId: string }) =>
      rows(sql`
        update agent_jobs set summarized_at = summarized_at - interval '31 minutes' where id = ${lead.jobId}`);
    const quiet = { left: 0, tries: 0, told: true, asked: false, open: false };
    /** Whether the team agent is shown the model's name of the job on its page, and finds the job by it. */
    const shown = async (lead: { jobId: string }, name: string) => {
      const { job } = await getJob(ctx, desk, lead.jobId);
      const { found } = await searchMessages(ctx, desk, { q: name, limit: 9 });
      return {
        named: job.label === name && job.now !== null,
        found: found.jobs.data.some(({ job: id }) => id === lead.jobId),
      };
    };
    /** Which of these jobs one call takes. The jobs of the tests above are in the workspace too. */
    const taken = async (jobs: Record<string, { jobId: string }>) => {
      const rowsOf = () =>
        rows<{ id: string; row: string }>(sql`
          select j.id, (j.unsummarized, j.summarized_at, j.written_at)::text as row from agent_jobs j
           where j.workspace_id = ${fx.kenso}`);
      const before = new Map((await rowsOf()).map(({ id, row: was }) => [id, was]));
      const count = await renewJobWords(worker, fx.kenso);
      const changed = (await rowsOf()).filter(({ id, row: is }) => before.get(id) !== is);
      expect(changed.length).toBe(count);
      return Object.keys(jobs).filter((name) => changed.some(({ id }) => id === jobs[name]?.jobId));
    };

    await rule('Salaries');
    const [theirs, own] = [await named(desk, 'Gate'), await named(bob, 'Yard')];
    // Words without a time: the worker of before the time was kept wrote them while a deploy ran, and
    // that deploy's fill had passed the job (JOB_WRITTEN_AT in packages/db/src/migrate.ts).
    const early = await named(desk, 'Shed');
    await rows(sql`update agent_jobs set written_at = null where id = ${early.jobId}`);
    // And a job whose last message is three months old.
    const stale = await named(desk, 'Barn');
    await rows(
      sql`update agent_jobs set last_at = now() - interval '90 days' where id = ${stale.jobId}`,
    );
    const jobs = { theirs, own, early, stale };
    expect([await at(theirs), await at(own)]).toEqual([quiet, quiet]);
    // DEV-35522: the one without a time is told by the time that the deploy would have given it, which
    // is the time it was due by. That one is since the rule they were written by, so the agent is shown
    // the words and finds the job by them as before the deploy, also before anything gave them a time.
    expect(await at(early)).toEqual(quiet);
    expect(await shown(early, 'Shed')).toEqual({ named: true, found: true });
    // The worker gives them that time, and nothing is due: no model is asked.
    expect(await taken(jobs)).toEqual(['early']);
    expect(await at(early)).toEqual(quiet);
    expect(await shown(early, 'Shed')).toEqual({ named: true, found: true });
    expect(await renewJobWords(worker, fx.kenso)).toBe(0);
    expect([await at(theirs), await at(own)]).toEqual([quiet, quiet]);

    // A new rule: the agent is told none of its words, and each job is due once, with no message. Also
    // one whose last message is months old (DEV-35522): until then only a job of the last day was
    // taken, and an older one went without its name until its next message. Not the job of its
    // person's own agent, who reads its words as ever.
    await rule('More');
    expect(await at(theirs)).toEqual({ ...quiet, told: false });
    expect(await shown(stale, 'Barn')).toEqual({ named: false, found: false });
    expect(await taken(jobs)).toEqual(['theirs', 'early', 'stale']);
    expect(await at(theirs)).toEqual({ ...quiet, left: 1, told: false, asked: true });
    expect(await at(stale)).toEqual({ ...quiet, left: 1, told: false, asked: true });
    expect(await at(own)).toEqual({ ...quiet, told: false });
    // Never twice for one rule.
    expect(await renewJobWords(worker, fx.kenso)).toBe(0);
    // The old one has its name back from what the agent reads under that rule, with no new message.
    await waited(stale);
    await describeJob(stale, jobAnswer({ label: 'Barn' }));
    expect(await at(stale)).toEqual(quiet);
    expect(await shown(stale, 'Barn')).toEqual({ named: true, found: true });
    expect(await renewJobWords(worker, fx.kenso)).toBe(0);
    // A model that answers badly is asked three times, half an hour apart, and no more.
    for (const tries of [1, 2, 0]) {
      await waited(theirs);
      await describeJob(theirs, { text: 'no' });
      expect(await at(theirs)).toMatchObject({ left: tries === 0 ? 0 : 1, tries, told: false });
      expect(await renewJobWords(worker, fx.kenso)).toBe(0);
    }
    expect(await jobAt(theirs)).toMatchObject({ label: 'Gate' });

    // The next rule, by the board's own step this time: due once more, and written under that rule.
    await rule('Even more');
    await settle();
    expect(await at(theirs)).toEqual({ ...quiet, left: 1, told: false, asked: true });
    await waited(theirs);
    await describeJob(theirs, jobAnswer({ label: 'Nine' }));
    expect(await at(theirs)).toEqual(quiet);
    expect(await jobAt(theirs)).toMatchObject({ label: 'Nine' });
    expect(await renewJobWords(worker, fx.kenso)).toBe(0);
    expect(await at(theirs)).toEqual(quiet);
    // With no rule nothing is due: every word is told as it was.
    await rows(
      sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
    );
    expect(await renewJobWords(worker, fx.kenso)).toBe(0);
  });

  // DEV-34938: it runs after every job of a rule, and each minute something was judged. It went through
  // every job of the workspace and asked for each whether a team agent started it.
  it('looks for words from before a rule among the jobs of team agents alone, however many jobs a workspace has', async () => {
    const LIST = 'select t.id from agent_jobs_to_renew(agent_rules_since()) t (id)';
    const RENEW = 'select renew_agent_job_words(agent_rules_since(), 500)';
    /** What each of the two reads: in all, and of the jobs and of the sessions alone. */
    type Read = { pages: number; jobs: { pages: number; rows: number }; sessions: number };
    type Cost = { list: Read; renew: Read; taken: number[]; sessions: number };
    class Undone extends Error {
      readonly cost: Cost;
      constructor(cost: Cost) {
        super('undone');
        this.cost = cost;
      }
    }
    // So many jobs of a person's own agent with words from before the rule, and one of a team agent among
    // them. In a transaction that is undone, and in a workspace of their own (DEV-37924): among the other
    // tests' the look also reads each job of a team agent that they left, in every version Postgres still
    // keeps. It keeps those while any transaction from before is open on the server, also another test
    // file's in another database, so the same look read 227 pages, and 398 beside one that stayed open.
    const look = async (jobs: number): Promise<Cost> => {
      const run = fx.admin.transaction(async (tx) => {
        const [own] = await tx.execute<{ id: string }>(sql`
          insert into workspaces (organization_id, name, slug, agent_messages)
          select organization_id, 'Many jobs', 'many-jobs', true from workspaces where id = ${fx.kenso} returning id`);
        const workspace = own?.id as string;
        await tx.execute(sql`
          insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at, applied_at)
          values (${workspace}, '\\x00', 'active', array[${fx.b}::uuid], ${fx.b}, now(), now())`);
        const [team] = await tx.execute<{ id: string }>(sql`
          insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
          values ('agent', 'night desk', ${workspace}, 'workspace', ${fx.b}) returning id`);
        await tx.execute(sql`
          with s as (
            insert into agent_sessions (workspace_id, address, principal_id, person_id, id, root_id, job_id, harness, client_session)
            select ${workspace}, 'plan' || i, case when i = 250 then ${team?.id}::uuid else ${alice.principalId}::uuid end,
                   case when i = 250 then ${fx.b}::uuid else ${fx.a}::uuid end,
                   md5('plan' || i)::uuid, md5('plan' || i)::uuid, md5('plan' || i)::uuid, 'codex', 'plan' || i
              from generate_series(1, ${jobs}::int) i returning id, person_id)
          insert into agent_jobs (id, workspace_id, person_id, label_enc, title_enc, summarized_at, written_at)
          select id, ${workspace}, person_id, '\\x00', '\\x00', now() - interval '1 hour', now() - interval '1 hour' from s`);
        for (const table of ['agent_sessions', 'agent_jobs', 'principals']) {
          await tx.execute(sql.raw(`analyze ${table}`));
        }
        await tx.execute(sql`select set_config('app.workspace_id', ${workspace}, true)`);
        await tx.execute(sql`set local role onebrain_worker`);
        const read = async (statement: string): Promise<Read> => {
          const { pages } = await costOf(tx, statement);
          const { pages: ofJobs, rows } = await costOf(tx, statement, 'agent_jobs');
          const { pages: sessions } = await costOf(tx, statement, 'agent_sessions');
          return { pages, jobs: { pages: ofJobs, rows }, sessions };
        };
        const taken = async () => {
          const [found] = await tx.execute<{ team: number; others: number }>(sql`
            select count(*) filter (where id = md5('plan250')::uuid)::int as team,
                   count(*) filter (where id <> md5('plan250')::uuid)::int as others
              from agent_jobs where workspace_id = ${workspace} and unsummarized > 0`);
          return [found?.team as number, found?.others as number];
        };
        // The worker reads once which jobs there are (agent_jobs_to_renew), and takes them by their ids.
        const list = await read(LIST);
        // costOf runs it twice: the first time takes the team agent's job, the counted one finds none.
        const before = await taken();
        const renew = await read(RENEW);
        const [size] = await tx.execute<{ pages: number }>(
          sql`select (pg_relation_size('agent_sessions') / 8192)::int as pages`,
        );
        throw new Undone({
          list,
          renew,
          taken: [...before, ...(await taken())],
          sessions: size?.pages as number,
        });
      });
      return run.catch((error: unknown) => {
        if (error instanceof Undone) return error.cost;
        throw error;
      });
    };
    const [few, many] = [await look(500), await look(5_000)];
    expect([few.taken, many.taken]).toEqual([
      [0, 0, 1, 0],
      [0, 0, 1, 0],
    ]);
    for (const step of ['list', 'renew'] as const) {
      // Of the jobs the same few, however many the workspace has: the team agent's one, and enough to tell
      // that others are old too. 8 rows for the list and 13 for both steps, in 10 to 25 pages. The rows are
      // the claim. The pages may differ by the indexes, which Postgres looks into again when it plans again,
      // and by less than a walk through the table alone, which has some 50 jobs on a page.
      const [some, all] = [few[step].jobs, many[step].jobs];
      expect(all.rows - some.rows, step).toBeLessThan(20);
      expect(all.pages - some.pages, step).toBeLessThan((5_000 - 500) / 100);
      // The sessions do grow: where one key started nearly all of them, as here, Postgres goes through their
      // table, 40 on a page, and not by the index of the keys. Once at most, and never one by one.
      expect(many[step].sessions, step).toBeLessThan(many.sessions + 50);
      // In all 150 to 170 pages, most of them that table. As a join it read 10,154: two for each job of the
      // workspace.
      expect(many[step].pages, step).toBeLessThan(300);
    }
  });

  // DEV-35522: no bound of a day any more, so a rule can make thousands of old jobs due. The worker
  // reads once which ones (agent_jobs_to_renew), and takes them 500 at a time in the order of their ids.
  it('takes the old jobs of a rule in pages of 500, in the order of their ids, and each once', async () => {
    const team = await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', 'page desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
    // 1,100 jobs of the team agent, named a year ago, and their last message is as old.
    await rows(sql`
      with s as (
        insert into agent_sessions (workspace_id, address, principal_id, person_id, id, root_id, job_id, harness, client_session)
        select ${fx.kenso}, 'page' || i, ${team.id}::uuid, ${fx.b}::uuid, md5('page' || i)::uuid, md5('page' || i)::uuid,
               md5('page' || i)::uuid, 'codex', 'page' || i
          from generate_series(1, 1100) i returning id, person_id)
      insert into agent_jobs (id, workspace_id, person_id, label_enc, title_enc, summarized_at, written_at, last_at)
      select id, ${fx.kenso}, person_id, '\\x00', '\\x00', now() - interval '1 year', now() - interval '1 year',
             now() - interval '1 year' from s`);
    const mine = sql`(select md5('page' || i)::uuid from generate_series(1, 1100) i)`;
    await rule('Pages');
    try {
      /** The ids of each page a run asks for. */
      const run = async () => {
        const { db, statements } = recordingDb(fx.worker);
        const count = await renewJobWords({ ...worker, db }, fx.kenso);
        const pages = statements
          .filter(({ sql: asked }) => asked.includes('renew_agent_job_words('))
          .map(({ params }) => String(params.at(-1)).slice(1, -1).split(','));
        return { count, pages };
      };
      const { count, pages } = await run();
      const all = pages.flat();
      // Each of the 1,100, and what the tests above left of team agents' jobs.
      expect(all.length).toBeGreaterThanOrEqual(1100);
      expect(count).toBe(all.length);
      expect(pages.map((page) => page.length)).toEqual([
        ...Array.from({ length: Math.floor(all.length / 500) }, () => 500),
        ...(all.length % 500 ? [all.length % 500] : []),
      ]);
      // In the order of their ids, over all pages, and none twice.
      expect(all).toEqual([...new Set(all)].sort());
      const due = await rows<{ id: string }>(sql`
        select j.id from agent_jobs j
         where j.id in ${mine} and j.unsummarized = 1
           and j.summarized_at = (select max(activated_at) from access_rules where state = 'active')`);
      expect(due).toHaveLength(1100);
      expect(due.every(({ id }) => all.includes(id))).toBe(true);
      // Never twice for one rule: the next run reads which ones there are, and asks for no page.
      expect(await run()).toEqual({ count: 0, pages: [] });
    } finally {
      await rows(
        sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
      );
      await rows(sql`delete from agent_jobs where id in ${mine}`);
      await rows(sql`delete from agent_sessions where id in ${mine}`);
    }
  });

  // DEV-35522: what that costs the database. Which jobs there are is read once for a run, by the team
  // agents' keys, their sessions and the jobs of those: a page or so for each job a team agent ever
  // started, and none for anybody else's. A page of 500 then reads and writes those 500 by their ids,
  // the same at 1,000 jobs of the agent and at 20,000.
  it('reads the old jobs of a team agent once, and a page of them costs the same however many there are', async () => {
    await rule('Old');
    type Cost = { list: number; few: number; many: number; found: number[]; due: number[] };
    class Undone extends Error {
      readonly cost: Cost;
      constructor(cost: Cost) {
        super('undone');
        this.cost = cost;
      }
    }
    // In a transaction that is undone: no other test has these jobs in its workspace.
    const run = fx.admin.transaction(async (tx) => {
      const [team] = await tx.execute<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'old desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      /** Jobs with words from a year ago: every second one the team agent's, the others of a person's own agent. */
      const jobs = async (from: number, to: number) => {
        await tx.execute(sql`reset role`);
        await tx.execute(sql`
          with s as (
            insert into agent_sessions (workspace_id, address, principal_id, person_id, id, root_id, job_id, harness, client_session)
            select ${fx.kenso}, 'old' || i, case when i % 2 = 0 then ${team?.id}::uuid else ${alice.principalId}::uuid end,
                   case when i % 2 = 0 then ${fx.b}::uuid else ${fx.a}::uuid end,
                   md5('old' || i)::uuid, md5('old' || i)::uuid, md5('old' || i)::uuid, 'codex', 'old' || i
              from generate_series(${from}::int, ${to}::int) i returning id, person_id)
          insert into agent_jobs (id, workspace_id, person_id, label_enc, title_enc, summarized_at, written_at, last_at)
          select id, ${fx.kenso}, person_id, '\\x00', '\\x00', now() - interval '1 year', now() - interval '1 year',
                 now() - interval '1 year' from s`);
        for (const table of ['agent_sessions', 'agent_jobs', 'principals']) {
          await tx.execute(sql.raw(`analyze ${table}`));
        }
        await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
        await tx.execute(sql`set local role onebrain_worker`);
      };
      /** Those of them that wait, in the order the worker takes them. */
      const waiting = () =>
        tx.execute<{ id: string }>(sql`
          select t.id from agent_jobs_to_renew(agent_rules_since()) t (id)
           where t.id in (select md5('old' || i)::uuid from generate_series(1, 40000) i) order by t.id`);
      /** A page of 500 of them: how many it took, and the pages of our tables and indexes it read. */
      const page = async (found: { id: string }[], from: number) => {
        const ids = `{${found
          .slice(from, from + 500)
          .map(({ id }) => id)
          .join(',')}}`;
        const read = async () =>
          Number((await tx.execute<{ n: number }>(sql`select ${PAGES_READ} as n`))[0]?.n);
        const before = await read();
        const [taken] = await tx.execute<{ due: number }>(
          sql`select renew_agent_job_words(agent_rules_since(), ${ids}::uuid[]) as due`,
        );
        return { due: taken?.due ?? 0, pages: (await read()) - before };
      };

      // 1,000 jobs of the team agent among 2,000. The first page is not counted: it reads what a
      // connection reads once of a table.
      await jobs(1, 2000);
      const first = await waiting();
      await page(first, 0);
      const few = await page(first, 500);
      // And 20,000 among 40,000.
      await jobs(2001, 40_000);
      const list = await costOf(
        tx,
        'select t.id from agent_jobs_to_renew(agent_rules_since()) t (id)',
      );
      const rest = await waiting();
      const many = await page(rest, 0);
      throw new Undone({
        list: list.pages,
        few: few.pages,
        many: many.pages,
        found: [first.length, rest.length],
        due: [few.due, many.due],
      });
    });
    const cost = await run.catch((error: unknown) => {
      if (error instanceof Undone) return error.cost;
      throw error;
    });
    expect(cost.found).toEqual([1000, 19_000]);
    expect(cost.due).toEqual([500, 500]);
    // 22,792 pages here for the 20,000 jobs of the agent, once for a run: 1.1 for a job.
    expect(cost.list).toBeLessThan(40_000);
    // 18,440 pages for a page of 500 at 1,000 jobs of the agent and 19,140 at 20,000, the indexes a
    // level deeper: some 38 for a job, which is its row by its id, its session and that one's key, the
    // lock, and the write with every index of the table. Read for each page again, the list would be
    // 22,792 more at 20,000 jobs.
    expect(cost.many).toBeLessThan(cost.few * 1.25);
    expect(cost.many).toBeLessThan(30_000);
  }, 120_000);

  it('keeps count of what came in meanwhile, and writes nothing over an erasure', async () => {
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    await say(helper, lead, 'One');
    whileAsked(async () => {
      await say(helper, lead, 'Two');
      await say(helper, lead, 'Three');
    });
    await describeJob(lead, jobAnswer());
    expect(await jobAt(lead)).toMatchObject({ unsummarized: 2, messages: 1, label: 'Invoices' });
    await rows(
      sql`update agent_jobs set summarized_at = now() - interval '31 minutes' where id = ${lead.jobId}`,
    );
    whileAsked(() => erasure('done'));
    await describeJob(lead, jobAnswer({ now: 'Done' }));
    expect(await jobAt(lead)).toMatchObject({ unsummarized: 2, now: 'Fixing the last red test' });
  });

  it('costs the same statements for 3 and for 60 messages, and reads 24,000 characters at most', async () => {
    const counts: number[] = [];
    for (const many of [3, 60]) {
      const lead = await session(alice);
      const helper = await session(alice, { inside: lead.client, agent: 'one' });
      const other = await session(bob);
      for (let i = 0; i < many; i += 1) {
        await say(helper, lead, `${i} `.padEnd(900, 'x'));
        if (i % 3 === 0) await say(lead, other, `${i} `.padEnd(900, 'y'));
      }
      const { db, statements } = recordingDb(fx.worker, { selects: true });
      await describeJob(lead, jobAnswer(), { ...worker, db });
      expect((await jobAt(lead)).label).toBe('Invoices');
      counts.push(statements.length);
      expect(lastRequest().length).toBeLessThanOrEqual(24_000);
    }
    expect(counts[0]).toBe(counts[1]);
    expect(counts[0]).toBeLessThanOrEqual(16);
  }, 60_000);

  it('sends by sendMessage are due the same way', async () => {
    const a = await session(alice);
    const b = await session(alice);
    const [sent] = await sendMessage(ctx, alice, {
      from: a.address,
      to: b.address,
      text: 'Port 8080',
    });
    const talk = await talkOf(sent?.id as string);
    await pass(talk, 3);
    await tick();
    expect(sentTalks()).toEqual([talk]);
    expect(sentJobs().sort()).toEqual([a.jobId, b.jobId].sort());
  });
});
