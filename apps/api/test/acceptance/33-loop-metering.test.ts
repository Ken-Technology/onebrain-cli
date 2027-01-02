import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NOT_TYPED } from '../../../../packages/domain/src/loop/transcript.ts';
import { postSession, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Steps 16 and 19 of the loop's acceptance test, and step 1 on GET loop/status (task 04's slice
// read the same flag from GET loop/settings).
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const SESSION = [
  'user: When does the Acme contract renew?',
  'assistant: The Acme renewal moved from March to April this year.',
].join('\n');
const QUOTE = 'The Acme renewal moved from March to April this year.';
type Call = Awaited<ReturnType<Stack['model']['calls']>>[number];

/** A Chat Completions call to the `fake` entry (the `fake-down` entry's path starts with /down). */
const isChatCall = (call: Call) => call.route === 'POST /v1/chat/completions';

/**
 * The usage the fake server answered one call with, by task 03's rule: a token is four characters
 * rounded up, input is the system text and every message, output is the answer's JSON, nothing cached.
 */
const fakeUsage = (call: Call, answer: unknown) => ({
  inputTokens: Math.ceil(
    call.messages.reduce((sum, message) => sum + message.content.length, 0) / 4,
  ),
  cachedTokens: 0,
  outputTokens: Math.ceil(JSON.stringify(answer).length / 4),
});

describe('loop acceptance: metering and the cap (steps 16 and 19)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  const status = async () => {
    const reply = await rest(stack, admin).get('loop/status');
    expect(reply.status).toBe(200);
    return reply.body;
  };
  const chatCalls = async () => (await stack.model.calls()).filter(isChatCall);
  const extractionOf = (sourceId: string) =>
    stack.adminSql`select state, attempts from extractions where source_item_id = ${sourceId}`;
  const loopMemories = async () => {
    const [row] = await stack.adminSql`select count(*)::int as n from memories
      where author_principal_id = (select agent_id from loop_settings limit 1)`;
    return row?.n as number;
  };

  it('1. off by default: GET loop/status says off, with nothing waiting and nothing spent', async () => {
    expect(await status()).toMatchObject({
      enabled: false,
      paused: null,
      sourcesWaiting: 0,
      memoriesThisMonth: 0,
      proposals: { pending: 0, applied: 0 },
      monthlyCapCents: null,
      lastRun: null,
    });
    expect((await status()).usage).toMatchObject({
      calls: 0,
      charsRead: 0,
      pagesRead: 0,
      costCents: 0,
    });
    const on = await rest(stack, admin).put('loop/settings', {
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    expect(on.status).toBe(200);
    await stack.tick(); // the switch-on's loop-run job, and anything it queues
  });

  it('16. over the cap a new session stays queued, the status says paused: cap, remember still works, and raising the cap lets it run', async () => {
    // Usage above a cap of 1 cent: 2 cents spent this month.
    await stack.adminSql`insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read,
        input_tokens, cached_tokens, output_tokens, cost_microusd, batch, at)
      values ((select id from workspaces where slug = 'kenso'), 'extract', 'fake', 'fake-model', 0, 0, 0, 0, 20000, false, now())`;
    expect((await rest(stack, admin).put('loop/settings', { monthlyCapCents: 1 })).status).toBe(
      200,
    );

    const seen = (await chatCalls()).length;
    const posted = await postSession(stack, a, SESSION, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();
    await stack.tick(); // a second tick waits again: still no call, still no retry spent
    expect((await extractionOf(posted.body.id)).map((row) => ({ ...row }))).toEqual([
      { state: 'queued', attempts: 0 },
    ]);
    expect((await chatCalls()).length).toBe(seen);
    expect(await status()).toMatchObject({
      enabled: true,
      paused: 'cap',
      monthlyCapCents: 1,
      sourcesWaiting: 1,
    });
    for (const token of [a, b]) {
      const refused = await rest(stack, token).get('loop/status');
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('forbidden');
    }

    const saved = await runCli(
      stack,
      ['remember', 'Acme prefers invoices by email', '--folder', 'clients/acme'],
      { token: a },
    );
    expect(saved.code, saved.stderr).toBe(0);
    expect(saved.stdout).toMatch(UUID);
    expect(saved.stdout).toContain('status: unreviewed');

    // The cap check stored why it waits; GET loop/settings shows the stored reason.
    expect((await rest(stack, admin).get('loop/settings')).body.pausedReason).toBe('cap');

    // Raising the cap lets it run at the next tick this test drives (the image's loop schedules
    // are deleted when the stack attaches, helpers.ts). Scripted before the raise.
    await stack.model.script([
      {
        answer: {
          items: [{ text: 'The Acme renewal moved to April.', quote: QUOTE, kind: 'fact' }],
        },
      },
      { answer: { decision: 'different', memoryId: null } }, // a merge call, if the merge job makes one
    ]);
    const raised = await rest(stack, admin).put('loop/settings', { monthlyCapCents: 500 });
    expect(raised.status).toBe(200);
    expect(raised.body.pausedReason).toBeNull(); // putLoopSettings clears it on a cap change
    expect((await status()).paused).toBeNull();
    await stack.tick();
    await stack.model.script([]); // drop a step nobody took
    expect((await extractionOf(posted.body.id)).map((row) => ({ ...row }))).toEqual([
      { state: 'done', attempts: 0 },
    ]);
    expect((await chatCalls()).length).toBeGreaterThan(seen);
    expect(await loopMemories()).toBe(1);
    expect(await status()).toMatchObject({ paused: null, sourcesWaiting: 0, memoriesThisMonth: 1 });
  });

  it('19. GET loop/status reports the calls, text read and tokens the fake counted, and no model_usage row holds text', async () => {
    const markIn = ['zebra', Math.random().toString(36).slice(2, 10)].join('-');
    const markOut = ['okapi', Math.random().toString(36).slice(2, 10)].join('-');
    const session = [
      `user: Note for ${markIn}: when is the Acme kickoff?`,
      `assistant: The Acme kickoff is on Monday, ${markIn}.`,
    ].join('\n');
    const answers = [
      {
        items: [
          {
            text: `The Acme kickoff is on Monday (${markOut}).`,
            quote: `The Acme kickoff is on Monday, ${markIn}.`,
            kind: 'fact',
          },
        ],
      },
      { decision: 'different', memoryId: null },
    ];
    const before = await status();
    const seen = (await chatCalls()).length;
    const [mark] =
      await stack.adminSql`select coalesce(max(at), 'epoch'::timestamptz) as at from model_usage`;

    await stack.model.script(answers.map((answer) => ({ answer })));
    expect((await postSession(stack, a, session, { folder: 'clients/acme' })).status).toBe(201);
    await stack.tick();
    await stack.model.script([]);

    const after = await status();
    const calls = (await chatCalls()).slice(seen);
    expect(calls.length).toBeGreaterThan(0);
    // The new calls took the scripted answers in order; with none left the fake answers { items: [] }.
    const counted = calls
      .map((call, i) => fakeUsage(call, i < answers.length ? answers[i] : { items: [] }))
      .reduce(
        (sum, u) => ({
          inputTokens: sum.inputTokens + u.inputTokens,
          cachedTokens: sum.cachedTokens + u.cachedTokens,
          outputTokens: sum.outputTokens + u.outputTokens,
        }),
        { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
      );
    expect(after.usage.calls - before.usage.calls).toBe(calls.length);
    expect(after.usage.inputTokens - before.usage.inputTokens).toBe(counted.inputTokens);
    expect(after.usage.cachedTokens - before.usage.cachedTokens).toBe(counted.cachedTokens);
    expect(after.usage.outputTokens - before.usage.outputTokens).toBe(counted.outputTokens);

    // Text read: the extraction read the session, its `user:` line as typed by no person (S-tier
    // F3); the status adds up every new row.
    const fresh =
      await stack.adminSql`select job_kind, chars_read from model_usage where at > ${mark?.at}`;
    expect(fresh.find((row) => row.job_kind === 'extract')?.chars_read).toBe(
      session.replace(/^user: /gm, `user: ${NOT_TYPED} `).length,
    );
    const read = fresh.reduce((sum, row) => sum + Number(row.chars_read), 0);
    expect(after.usage.charsRead - before.usage.charsRead).toBe(read);
    expect(after.usage.pagesRead).toBe(Math.ceil(after.usage.charsRead / 3000));

    // No model_usage row holds text: three columns can, and they hold names from fixed lists.
    const textColumns = await stack.adminSql`select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'model_usage'
        and data_type in ('text', 'character varying', 'character', 'json', 'jsonb', 'bytea', 'ARRAY', 'USER-DEFINED')
      order by column_name`;
    expect(textColumns.map((row) => row.column_name)).toEqual(['endpoint', 'job_kind', 'model']);
    for (const {
      row,
    } of await stack.adminSql`select row_to_json(u)::text as row from model_usage u`) {
      for (const text of [markIn, markOut, 'Acme', 'kickoff', 'April']) {
        expect(row).not.toContain(text);
      }
    }
    for (const row of await stack.adminSql`select distinct job_kind, endpoint, model from model_usage`) {
      expect(['extract', 'merge', 'draft']).toContain(row.job_kind);
      expect(row.endpoint).toBe('fake');
      expect(row.model).toMatch(/^[\w.:/-]{1,100}$/);
    }
  });
});
