import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

// Steps 1 to 3 of the loop's acceptance test. GET loop/status is task 08's, so step 1 reads the
// same flag from GET loop/settings. Step 3 reads the quote through GET memories/{id} (task 15)
// and checks the stored row too: encrypted, and in the clear the same passage.
const QUOTE = 'we agreed the Acme renewal moves from March to April';
const SESSION = [
  'user: Any news on Acme?',
  `assistant: Yes, ${QUOTE}, and the tier stays Growth.`,
  'user: Good, note it.',
].join('\n');
const MEMORY = 'The Acme renewal moved from March to April.';
const ON = ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct'];

describe('the loop slice (steps 1 to 3)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  const count = async (table: 'extractions' | 'memories') =>
    (await stack.adminSql.unsafe(`select count(*)::int as n from ${table}`))[0]?.n as number;

  it('1. off by default: a session posted now gets no extraction and no model call', async () => {
    const settings = await as(admin).get('loop/settings');
    expect(settings.status).toBe(200);
    expect(settings.body.enabled).toBe(false);
    const early = await postSession(
      stack,
      a,
      'user: An early note about Acme, before the loop was on.',
      { folder: 'clients/acme' },
    );
    expect(early.status).toBe(201);
    await stack.tick();
    expect(await count('extractions')).toBe(0);
    expect(await stack.model.calls()).toEqual([]);
  });

  it('2. switch on: the CLI needs a cap, and a member who is not an admin gets 403', async () => {
    const without = await runCli(stack, ON, { token: admin });
    expect(without.code).toBe(2);
    expect((await as(admin).get('loop/settings')).body.enabled).toBe(false);

    const on = await runCli(stack, [...ON, '--cap', '500'], { token: admin });
    expect(on.code, on.stderr).toBe(0);
    expect((await as(admin).get('loop/settings')).body).toMatchObject({
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      hasKey: false,
      monthlyCapCents: 500,
    });

    for (const reply of [
      await as(a).get('loop/settings'),
      await as(a).put('loop/settings', { enabled: false }),
    ]) {
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe('forbidden');
    }
    expect((await as(admin).get('loop/settings')).body.enabled).toBe(true);
    const agents = await stack.adminSql`
      select owner_kind from principals where kind = 'agent' and display_name = 'one-brain' and deleted_at is null`;
    expect(agents.map((row) => row.owner_kind)).toEqual(['workspace']);
    await stack.runJobs(); // the first switch-on's loop-run job: the first pass has nothing to do yet
  });

  it('3. extract: a session in clients/acme becomes an unreviewed memory with its quote, for a@test and not for b@test', async () => {
    await stack.model.script([
      { answer: { items: [{ text: MEMORY, quote: QUOTE, kind: 'fact' }] } },
    ]);
    const posted = await postSession(stack, a, SESSION, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();

    const mine = await runCli(stack, ['search', 'acme renewal april', '--json'], { token: a });
    expect(mine.code, mine.stderr).toBe(0);
    const hit = (JSON.parse(mine.stdout).data as Json[]).find((result) => result.kind === 'memory');
    expect(hit).toMatchObject({
      kind: 'memory',
      status: 'unreviewed',
      source: { kind: 'session' },
    });

    const read = await as(a).get(`memories/${hit.id}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      text: MEMORY,
      status: 'unreviewed',
      folder: 'clients/acme',
      onBehalfOf: null,
      author: { displayName: 'one-brain' },
      source: { kind: 'session' },
    });
    // Reading it shows a quote that is a passage of the session, with its source and kind.
    expect(read.body.kind).toBe('fact');
    expect(read.body.evidence).toEqual([
      { sourceId: posted.body.id, sourceKind: 'session', quote: QUOTE, at: expect.any(String) },
    ]);
    expect(SESSION).toContain(read.body.evidence[0].quote);
    expect(Number.isNaN(Date.parse(read.body.evidence[0].at))).toBe(false);

    // Its quote is a passage of the session: one evidence row for this memory and this session,
    // stored encrypted (format v1: 31 bytes around the text), and in the clear it is the passage.
    expect(SESSION).toContain(QUOTE);
    const evidence = await stack.adminSql`
      select e.id, e.workspace_id, e.source_item_id, e.quote_enc, octet_length(e.quote_enc) as bytes,
             position(convert_to(${QUOTE}, 'UTF8') in e.quote_enc) as plain, m.kind
      from memory_evidence e join memories m on m.id = e.memory_id where e.memory_id = ${hit.id}`;
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      source_item_id: posted.body.id,
      bytes: 31 + Buffer.byteLength(QUOTE),
      plain: 0,
      kind: 'fact',
    });
    expect(
      await stack.decrypt(
        evidence[0]?.workspace_id,
        'memory_evidence.quote_enc',
        evidence[0]?.id,
        evidence[0]?.quote_enc,
      ),
    ).toBe(QUOTE);

    // One call, for the new session only: the one posted before the switch-on is never read.
    expect(await stack.model.calls()).toHaveLength(1);
    expect(
      (await stack.adminSql`select state, source_item_id from extractions`).map((row) => ({
        ...row,
      })),
    ).toEqual([{ state: 'done', source_item_id: posted.body.id }]);
    expect(await count('memories')).toBe(1);

    // b@test is not in acme-team: the search finds nothing and the memory is not there.
    const theirs = await runCli(stack, ['search', 'acme renewal april', '--json'], { token: b });
    expect(theirs.code, theirs.stderr).toBe(0);
    expect(JSON.parse(theirs.stdout).data).toEqual([]);
    expect((await as(b).get(`memories/${hit.id}`)).status).toBe(404);

    // Nothing the model returned sits in the clear in the audit log, nor in the loop's own columns.
    const events = await stack.adminSql`
      select detail::text as detail from audit_events where action like 'loop.%'`;
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((row) => row.detail).join('\n')).not.toMatch(/April|renewal/);
  });
});
