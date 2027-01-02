import { createQueue, QUEUES, sendJob } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, postSession, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const QUOTE = 'The Acme renewal moved from March to April this year.';
const SESSION = ['user: When does the Acme contract renew?', `assistant: ${QUOTE}`].join('\n');

describe('loop acceptance: batches (step 18)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const on = await rest(stack, admin).put('loop/settings', {
      enabled: true,
      mode: 'batch',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    expect(on.status).toBe(200);
    expect(on.body.mode).toBe('batch');
    await stack.runJobs(); // the first switch-on's loop-run job: nothing to do yet
  });
  afterAll(() => stack?.stop());

  const runBatchJob = async () => {
    if (stack.ctx) {
      await stack.ctx.queue.send(QUEUES.loopBatch, {});
    } else {
      const queue = createQueue(stack.appUrl, 'sender');
      queue.on('error', () => {});
      await queue.start();
      await sendJob(queue, QUEUES.loopBatch, {});
      await queue.stop({ graceful: false });
    }
    await stack.runJobs(); // the batch job, then the merge and chunk jobs it leads to
  };
  const counts = async () => {
    const [row] = await stack.adminSql`select
      (select count(*)::int from memories) as memories,
      (select count(*)::int from memory_evidence) as evidence,
      (select count(*)::int from model_usage where batch) as usage,
      (select count(*)::int from loop_batches) as batches,
      (select count(*)::int from audit_events where action = 'loop.batch.finish') as finishes`;
    return { ...row };
  };
  const memoriesFor = async (token: string) => {
    const found = await rest(stack, token).post('search', { query: 'acme renewal april' });
    expect(found.status).toBe(200);
    return (found.body.data as Json[]).filter((hit) => hit.kind === 'memory');
  };

  it('18. in mode batch a session is submitted, the batch finishes, and the memories appear once', async () => {
    expect((await postSession(stack, a, SESSION, { folder: 'clients/acme' })).status).toBe(201);

    // The tick queues the extraction and sends no direct call; the batch job submits it.
    await stack.tick();
    await runBatchJob();
    const [submitted] =
      await stack.adminSql`select e.state, b.state as batch_state, b.kind, jsonb_array_length(b.items) as items
      from extractions e join loop_batches b on b.id = e.batch_id`;
    expect(submitted).toMatchObject({
      state: 'submitted',
      batch_state: 'submitted',
      kind: 'extract',
      items: 1,
    });
    const calls = await stack.model.calls();
    expect(calls.some((call) => call.route === 'POST /v1/batches')).toBe(true);
    // The session went out as one item of a batch, never as a call of its own.
    const completions = calls.filter((call) => call.route === 'POST /v1/chat/completions');
    expect(completions).toHaveLength(1);
    expect(completions[0]?.customId).not.toBeNull();
    expect(await memoriesFor(a)).toEqual([]);

    // The fake's batch finishes, with this answer for its one item: the next run applies it.
    await stack.model.script([
      {
        answer: {
          items: [{ text: 'The Acme renewal moved to April.', quote: QUOTE, kind: 'fact' }],
        },
      },
    ]);
    await stack.model.finishBatches();
    await runBatchJob();
    const mine = await memoriesFor(a);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.status).toBe('unreviewed');
    expect(await memoriesFor(b)).toEqual([]); // b@test cannot read clients/acme
    const once = await counts();
    expect(once).toMatchObject({ memories: 1, evidence: 1, batches: 1, finishes: 1 });
    const [done] =
      await stack.adminSql`select e.state, b.state as batch_state, b.finished_at from extractions e, loop_batches b`;
    expect(done).toMatchObject({ state: 'done', batch_state: 'finished' });
    expect(done?.finished_at).not.toBeNull();
    // Nothing of the session or the answer is in the batch row or the audit trail.
    const [stored] =
      await stack.adminSql`select (select items::text from loop_batches limit 1) as items,
      (select string_agg(detail::text, ' ') from audit_events where action like 'loop.batch.%') as detail`;
    expect(`${stored?.items} ${stored?.detail}`).not.toMatch(/April|renewal/);

    // Polling the finished batch again adds nothing.
    await stack.model.finishBatches();
    await runBatchJob();
    await stack.tick();
    expect(await counts()).toEqual(once);
    expect(await memoriesFor(a)).toHaveLength(1);
    expect(
      (await stack.model.calls()).filter((call) => call.route === 'POST /v1/chat/completions'),
    ).toHaveLength(1);
  });

  // Loop task 41. The image's worker also runs loop-batch every 10 minutes by its own schedule:
  // what these steps check holds whether or not one ran between two lines.
  const money = async () => {
    const [row] = await stack.adminSql`select
      (select coalesce(sum(cost_microusd), 0) from model_usage) as spent,
      (select coalesce(sum(estimate_microusd), 0) from loop_batches where state = 'submitted') as in_flight,
      (select count(*)::int from extractions where state = 'queued') as queued,
      (select count(*)::int from extractions where attempts > 0) as retried`;
    return {
      spent: Number(row?.spent),
      inFlight: Number(row?.in_flight),
      queued: row?.queued as number,
      retried: row?.retried as number,
    };
  };

  it('19. the batches in flight count against the cap: what does not fit waits, paused says cap, an endpoint change is refused, and a closed batch frees its room', async () => {
    // A cap 1 to 2 cents above what step 18 spent. A short window is estimated at about 5,000
    // micro-dollars (2,000 tokens out at 2 USD per million, and the prompt in), so two or three
    // of six fit.
    const cap = Math.floor((await money()).spent / 10_000) + 2;
    const capped = await rest(stack, admin).put('loop/settings', { monthlyCapCents: cap });
    expect(capped.status).toBe(200);
    for (let n = 1; n <= 6; n++) {
      const text = [`user: What about Acme item ${n}?`, `assistant: Item ${n} is settled.`].join(
        '\n',
      );
      expect((await postSession(stack, a, text, { folder: 'clients/acme' })).status).toBe(201);
    }
    await stack.tick();
    await runBatchJob();
    await runBatchJob(); // finds no room for the next window, and waits
    const held = await money();
    expect(held.spent + held.inFlight).toBeLessThanOrEqual(cap * 10_000);
    expect(held.queued).toBeGreaterThanOrEqual(2);
    expect(held.retried).toBe(0);
    const inFlight = await stack.adminSql`select items, estimate_microusd from loop_batches
      where state = 'submitted'`;
    expect(inFlight).toHaveLength(1);
    // Each item: its whole request (the system prompt, the schema and the window) at four
    // characters a token at 1 USD, and 2,000 tokens out at 2 USD per million. So more than the
    // window alone, which is all the estimate counted before loop task 48 (the exact sum is
    // pinned in packages/domain/test/loop/batch-ledger.test.ts).
    const items = inFlight[0]?.items as { charsRead: number }[];
    const windows = items.reduce((sum, item) => sum + Math.ceil(item.charsRead / 4) + 4_000, 0);
    expect(Number(inFlight[0]?.estimate_microusd)).toBeGreaterThan(windows);
    expect(Number(inFlight[0]?.estimate_microusd)).toBeLessThan(2 * windows);
    const status = (await rest(stack, admin).get('loop/status')).body;
    expect(status.paused).toBe('cap');
    expect(status.usage.inFlightCents).toBe(Math.ceil(held.inFlight / 10_000));

    // The batch is polled with this endpoint and key: changing either is refused while it runs.
    const moved = await rest(stack, admin).put('loop/settings', { endpoint: 'fake-down' });
    expect(moved.status).toBe(409);
    expect(moved.body.error.code).toBe('conflict');
    expect(moved.body.error.message).toMatch(/^1 batch is still running .*onebrain admin loop off/);

    await stack.model.finishBatches();
    await runBatchJob();
    const after = await money();
    expect(after.spent).toBeGreaterThan(held.spent); // the closed batch's real usage
    expect(after.spent - held.spent).toBeLessThan(held.inFlight); // far under its estimate
    expect(after.queued).toBeLessThan(held.queued); // its room went to the next windows
    expect(after.spent + after.inFlight).toBeLessThanOrEqual(cap * 10_000);
  });

  it('20. a closed batch leaves no file at the provider, and a delete that fails is tried again without failing the job', async () => {
    // How many batches the six windows of step 19 take depends on the cap's room and on the size
    // of one request, and the system prompt is part of that size. Close batches until the last
    // window is in one, so what follows is about the last batch whatever the prompt's length.
    for (let round = 0; round < 4 && (await money()).queued > 0; round++) {
      await stack.model.finishBatches();
      await runBatchJob();
    }
    expect((await money()).queued).toBe(0);
    await stack.model.finishBatches();
    await stack.model.failDeletes(1);
    await runBatchJob();
    // The run went on: every window is written, the last batch's included.
    const [left] = await stack.adminSql`select
      (select count(*)::int from extractions where state <> 'done') as open,
      (select count(*)::int from loop_batches where state = 'submitted') as running`;
    expect(left).toMatchObject({ open: 0, running: 0 });
    const refused = (await stack.model.calls()).filter((call) => call.route.startsWith('DELETE '));
    expect(refused.length).toBeGreaterThan(0);
    if (stack.ctx) {
      // In process no other run comes between: the batch keeps two tries and its files.
      const tries =
        await stack.adminSql`select cleanup from loop_batches where cleanup is not null`;
      expect(tries.map((row) => row.cleanup)).toEqual([{ key: 'server', left: 2 }]);
      expect((await stack.model.held()).files.length).toBeGreaterThan(0);
    }

    await runBatchJob(); // the failed delete again
    const pending = await stack.adminSql`select id from loop_batches where cleanup is not null`;
    expect(pending).toEqual([]);
    const held = await stack.model.held();
    expect(held.files).toEqual([]); // every input, output and error file
    // OpenAI has no route to delete a batch object: it keeps ids and counts, never text.
    const [batches] = await stack.adminSql`select count(*)::int as n from loop_batches`;
    expect(held.batches).toHaveLength(batches?.n as number);
    const status = (await rest(stack, admin).get('loop/status')).body;
    expect(status.usage.inFlightCents).toBe(0);
  });
});
