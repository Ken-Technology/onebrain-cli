import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postSession, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Steps 4 and 25 of the loop's acceptance test. Step 25's admin asks for old sources with
// `onebrain admin loop run --sources-since`; the member's refusal is checked on the route it calls.
const SESSION = [
  'user: Where are we with Acme?',
  'assistant: The renewal call is booked for Tuesday at ten.',
  'user: Thanks.',
].join('\n');
const INVENTED = 'Acme is moving to a competitor next quarter.';
const EARLY = [
  'user: Before the loop was on: Acme wants one yearly invoice.',
  'assistant: Noted.',
].join('\n');
const PRIVATE_EARLY = [
  'user: Private note: my Acme contact prefers calls on Fridays.',
  'assistant: Noted.',
].join('\n');
const FRIDAYS = {
  text: 'My Acme contact prefers calls on Fridays.',
  quote: 'my Acme contact prefers calls on Fridays',
  kind: 'preference',
};
const ON = ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'];
const NONE = {
  shape: 0,
  extra: 0,
  quote: 0,
  length: 0,
  empty: 0,
  hidden: 0,
  prompt: 0,
  duplicate: 0,
};

describe('extraction (steps 4 and 25)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let early = ''; // the session in clients/acme posted before the switch-on
  let privateEarly = ''; // a@test's private session posted before the switch-on
  // A day on or before every source this file posts.
  const since = new Date().toISOString().slice(0, 10);

  const as = (token: string) => rest(stack, token);
  const remember = async (text: string) => {
    const result = await runCli(stack, ['remember', text, '--folder', 'clients/acme'], {
      token: a,
    });
    if (result.code !== 0) throw new Error(`remember: ${result.stderr}`);
  };
  /** The calls the fake model received that carried this text. */
  const callsWith = async (text: string) =>
    (await stack.model.calls()).filter((call) =>
      call.messages.some((message) => message.content.includes(text)),
    );
  const extractionsOf = async (sourceId: string) =>
    (
      await stack.adminSql`select state from extractions where source_item_id = ${sourceId} order by ordinal`
    ).map((row) => row.state);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const shared = await postSession(stack, a, EARLY, { folder: 'clients/acme' });
    const mine = await postSession(stack, a, PRIVATE_EARLY, { private: true });
    if (shared.status !== 201 || mine.status !== 201) {
      throw new Error(`early sessions: ${shared.status} ${mine.status}`);
    }
    early = shared.body.id;
    privateEarly = mine.body.id;
    await remember('Acme prefers email to calls.'); // an agent_save source before the switch-on
    const on = await runCli(stack, ON, { token: admin });
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs(); // the first switch-on's loop-run job
    await remember('Acme invoices go to finance.'); // and one after
  });
  afterAll(() => stack?.stop());

  it('4. invented memories are dropped: an item whose quote is not in the session saves nothing, and the audit event counts one dropped', async () => {
    await stack.model.script([
      {
        answer: {
          items: [
            { text: INVENTED, quote: 'Acme told us they are moving to a competitor', kind: 'fact' },
          ],
        },
      },
    ]);
    const posted = await postSession(stack, a, SESSION, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();

    expect(await callsWith('renewal call is booked')).toHaveLength(1);
    expect(await extractionsOf(posted.body.id)).toEqual(['done']);

    // No memory with that text exists: the loop saved none, and every memory there is says something else.
    const byLoop = await stack.adminSql`
      select m.id from memories m join principals p on p.id = m.author_principal_id where p.display_name = 'one-brain'`;
    expect(byLoop).toEqual([]);
    for (const { id } of await stack.adminSql`select id from memories`) {
      const read = await as(a).get(`memories/${id}`);
      expect(read.status === 200 ? read.body.text : null).not.toBe(INVENTED);
    }

    const events = await stack.adminSql`
      select detail from audit_events where action = 'loop.extract' and resource_id = ${posted.body.id}`;
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toMatchObject({
      ordinal: 0,
      kept: 0,
      dropped: 1,
      droppedBy: { ...NONE, quote: 1 },
    });
    expect(JSON.stringify(events[0]?.detail)).not.toMatch(/Acme|competitor/);
  });

  it('25. old sources: sessions from before the switch-on wait until an admin asks; agent_save sources never get an extraction', async () => {
    await stack.tick();
    expect(await extractionsOf(early)).toEqual([]);
    expect(await extractionsOf(privateEarly)).toEqual([]);

    // A member who is not an admin cannot ask.
    const refused = await as(a).post('loop/run', { sourcesSince: since });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('forbidden');

    // The same answer for both old sessions: its quote is only in the private one.
    await stack.model.script([{ answer: { items: [FRIDAYS] } }, { answer: { items: [FRIDAYS] } }]);
    const run = await runCli(stack, ['admin', 'loop', 'run', '--sources-since', since], {
      token: admin,
    });
    expect(run.code, run.stderr).toBe(0);
    await stack.runJobs(); // the loop-run job: queueOldSources
    expect(await extractionsOf(early)).toHaveLength(1);
    expect(await extractionsOf(privateEarly)).toHaveLength(1);
    const [event] = await stack.adminSql`
      select e.detail, p.display_name from audit_events e join principals p on p.id = e.actor_principal_id
      where e.action = 'loop.old_sources' order by e.seq desc limit 1`;
    expect(event).toMatchObject({ detail: { queued: 2, since }, display_name: 'one-brain' });

    await stack.tick(); // the tick sends them like any other row
    expect(await extractionsOf(early)).toEqual(['done']);
    expect(await extractionsOf(privateEarly)).toEqual(['done']);
    expect(await callsWith('Acme wants one yearly invoice')).toHaveLength(1);
    expect(await callsWith('my Acme contact prefers calls on Fridays')).toHaveLength(1);

    // What the private session yielded stays its owner's: a@test reads it, the admin who asked and b@test get 404.
    const [memory] =
      await stack.adminSql`select id from memories where source_item_id = ${privateEarly}`;
    expect(memory).toBeDefined();
    expect((await as(a).get(`memories/${memory?.id}`)).body).toMatchObject({
      text: FRIDAYS.text,
      visibility: 'private',
    });
    for (const token of [admin, b]) {
      expect((await as(token).get(`memories/${memory?.id}`)).status).toBe(404);
    }

    // agent_save sources are memories already: neither the tick nor the run read them.
    // (setupKenso may save memories of its own, so count at least the two this file saved.)
    const [counts] = await stack.adminSql`
      select (select count(*)::int from source_items where kind = 'agent_save') as saved,
             (select count(*)::int from extractions e join source_items s on s.id = e.source_item_id
              where s.kind in ('agent_save', 'import')) as read`;
    expect(counts?.saved).toBeGreaterThanOrEqual(2);
    expect(counts?.read).toBe(0);
  });
});
