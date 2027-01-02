import { readFileSync } from 'node:fs';
import { FRESH_EXTRACT_PRIORITY, loadEnv } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import {
  applyExtraction,
  type Candidate,
  type DropReason,
  prepareExtraction,
  runExtraction,
} from '../../src/loop/extract.ts';
import { OLD_SOURCES_PER_RUN, queueOldSources } from '../../src/loop/old-sources.ts';
import { extractPrompt } from '../../src/loop/prompts/extract.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { NOT_TYPED } from '../../src/loop/transcript.ts';
import { reportOutcome } from '../../src/models/chain.ts';
import { EndpointTrouble } from '../../src/models/errors.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import type { CallMeta, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture, recordingDb, type Statement } from './helpers.ts';

const QUOTE = 'the Acme renewal moves from March to April';
const LONG = `Acme's onboarding checklist: ${'confirm the invoice contact, '.repeat(10).trim()}`; // 318 characters
const OTHER = 'Globex pays by card from next month';
// With windows of 110 tokens (440 characters) this session is exactly two windows, ONE (430
// characters as the reader writes it) and TWO (138). With the default 12,000 it is one.
const ONE = `user: Any news on Acme?\nassistant: Yes, ${QUOTE}. ${LONG}\n`;
const TWO = `user: And what about Globex, the other client we talked about?\nassistant: ${OTHER}.\n`;
/** A plain session as the reader writes it: its `user:` lines typed by no person (S-tier F3). */
const asRead = (text: string) => text.replace(/^user: /gm, `user: ${NOT_TYPED} `);
const NONE: Record<DropReason, number> = {
  shape: 0,
  extra: 0,
  quote: 0,
  length: 0,
  empty: 0,
  hidden: 0,
  prompt: 0,
  duplicate: 0,
};
const META: CallMeta = {
  endpoint: 'fake',
  model: 'fake-model',
  usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
  batch: false,
};

let fx: LoopFixture;
let small: LoopDeps; // the fixture's deps, with windows of 110 tokens
beforeAll(async () => {
  fx = await loopFixture();
  small = {
    ...fx.deps,
    env: loadEnv({
      EMBEDDINGS: 'fake',
      MODEL_ENDPOINTS: JSON.stringify(fx.deps.env.MODEL_ENDPOINTS),
      MODEL_DEFAULT: 'fake',
      MODEL_ALLOW_PRIVATE: 'true',
      LOOP_THRESHOLDS: JSON.stringify({ windowTokens: 110 }),
    }),
  };
});
afterAll(() => fx?.close());
beforeEach(async () => {
  // Extractions go with their sources.
  await fx.admin.execute(
    sql`delete from source_items where workspace_id in (${fx.kenso}, ${fx.other})`,
  );
  await fx.admin.execute(
    sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`,
  );
  fx.sent.length = 0;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
});

type Row = {
  id: string;
  ordinal: number;
  state: string;
  attempts: number;
  error_kind: string | null;
  candidates_enc: Buffer | null;
};
const rowsOf = (sourceId: string) =>
  fx.admin.execute<Row>(sql`
    select id, ordinal, state, attempts, error_kind, candidates_enc from extractions
    where source_item_id = ${sourceId} order by ordinal`);
const extractEvents = (sourceId: string) =>
  fx.admin.execute<{ detail: Record<string, unknown>; actor_principal_id: string }>(sql`
    select detail, actor_principal_id from audit_events
    where workspace_id = ${fx.kenso} and action = 'loop.extract' and resource_id = ${sourceId}
    order by seq`);
const run = (deps: LoopDeps, extractionId: string) =>
  runExtraction(deps, { workspaceId: fx.kenso, extractionId });
const userMessage = (call: number) => fx.provider.calls[call]?.messages[0]?.content;
const stored = async (row: Row | undefined): Promise<Candidate[]> =>
  JSON.parse(
    await fx.admin.transaction((tx) =>
      decryptField(
        tx,
        fx.ctx,
        fx.kenso,
        'extractions.candidates_enc',
        row?.id ?? '',
        row?.candidates_enc as Buffer,
      ),
    ),
  );
/**
 * A source, queued by the tick. Answers its id and its first extraction. The tick is that of
 * `deps`' server: a row keeps the cut of the server that queued it (extractions.cut), so a test
 * that reads with `small` queues with it.
 */
async function queued(content: string, options: { kind?: string; deps?: LoopDeps } = {}) {
  const sourceId = await fx.addSource(content, { kind: options.kind });
  await queueExtractions(options.deps ?? fx.deps, await fx.state());
  fx.sent.length = 0;
  const [first] = await rowsOf(sourceId);
  return { sourceId, first: first as Row };
}

describe('extraction per window', () => {
  it('reads a long source in windows: the first read adds a queued row per further window, and each is its own job and call', async () => {
    const { sourceId, first } = await queued(ONE + TWO, { deps: small });
    await run(small, first.id);
    expect((await rowsOf(sourceId)).map((row) => [row.ordinal, row.state])).toEqual([
      [0, 'done'],
      [1, 'queued'],
    ]);
    expect(fx.provider.calls).toHaveLength(1);
    expect(userMessage(0)).toBe(extractPrompt('session', asRead(ONE)).user);

    // The first read sends the new row at once, ahead of the backlog, with no tick (DEV-32621).
    const second = (await rowsOf(sourceId))[1] as Row;
    expect(fx.sent.map((job) => [job.name, job.data.extractionId, job.options])).toEqual([
      ['loop-extract', second.id, { singletonKey: second.id, priority: FRESH_EXTRACT_PRIORITY }],
    ]);
    // The tick, the safety net, sends it again like any other queued row: the queue keeps one.
    fx.sent.length = 0;
    await queueExtractions(small, await fx.state());
    expect(
      fx.sent.filter((job) => job.name === 'loop-extract').map((job) => job.data.extractionId),
    ).toEqual([second.id]);

    await run(small, second.id);
    expect(fx.provider.calls).toHaveLength(2);
    expect(userMessage(1)).toBe(extractPrompt('session', asRead(TWO)).user);
    expect((await rowsOf(sourceId)).map((row) => row.state)).toEqual(['done', 'done']);
    expect((await extractEvents(sourceId)).map((event) => event.detail.ordinal)).toEqual([0, 1]);

    // Reading row 0 again changes nothing: no third row, no third call.
    await run(small, first.id);
    expect(await rowsOf(sourceId)).toHaveLength(2);
    expect(fx.provider.calls).toHaveLength(2);
  });

  it('sends a source that fits one window whole, and an upload with the upload prompt', async () => {
    const { sourceId, first } = await queued(ONE + TWO);
    await run(fx.deps, first.id);
    expect(await rowsOf(sourceId)).toHaveLength(1);
    expect(userMessage(0)).toBe(extractPrompt('session', asRead(ONE + TWO)).user);

    const document = '# Acme\nThe renewal is in April.\n';
    const upload = await queued(document, { kind: 'upload' });
    await run(fx.deps, upload.first.id);
    expect(fx.provider.calls[1]?.system).toBe(extractPrompt('upload', document).system);
    expect(userMessage(1)).toBe(extractPrompt('upload', document).user);
  });

  it('skips a row whose window is gone and a source kind with no prompt, with no call, for good', async () => {
    const short = await fx.addSource('user: A short session.\n');
    const { id: gone } = await fx.one<{ id: string }>(
      sql`insert into extractions (workspace_id, source_item_id, ordinal) values (${fx.kenso}, ${short}, 3) returning id`,
    );
    expect(await prepareExtraction(fx.deps, gone)).toBeNull();

    const saved = await fx.addSource('A saved memory.', { kind: 'agent_save' });
    const { id: savedRow } = await fx.one<{ id: string }>(
      sql`insert into extractions (workspace_id, source_item_id) values (${fx.kenso}, ${saved}) returning id`,
    );
    await run(fx.deps, savedRow);

    expect(fx.provider.calls).toEqual([]);
    expect(await rowsOf(short)).toMatchObject([
      { state: 'skipped', error_kind: 'no_window', candidates_enc: null },
    ]);
    expect(await rowsOf(saved)).toMatchObject([{ state: 'skipped', error_kind: 'kind' }]);
    expect((await extractEvents(short))[0]?.detail).toEqual({
      extractionId: gone,
      ordinal: 3,
      kept: 0,
      dropped: 0,
      model: '',
      skipped: 'no_window',
    });
    expect((await extractEvents(saved))[0]?.detail).toMatchObject({
      extractionId: savedRow,
      ordinal: 0,
      skipped: 'kind',
    });

    // The tick does not send a skipped row again.
    await queueExtractions(fx.deps, await fx.state());
    expect(
      fx.sent.filter((job) => [gone, savedRow].includes(job.data.extractionId as string)),
    ).toEqual([]);
  });

  it('applies every drop rule to one answer, counts each reason in the audit event, and stores only what it keeps', async () => {
    const { sourceId, first } = await queued(ONE + TWO, { deps: small });
    const echo = extractPrompt('session', '')
      .system.split('\n')
      .find((line) => line.length >= 60) as string;
    fx.provider.script([
      {
        answer: {
          items: [
            { text: 'The Acme renewal moved from March to April.', quote: QUOTE, kind: 'decision' }, // kept
            { text: 'Acme is leaving.', quote: 'the client said they will churn', kind: 'fact' }, // quote: nowhere
            { text: 'Globex pays by card.', quote: OTHER, kind: 'fact' }, // quote: in the other window
            { text: 'Acme '.repeat(101), quote: QUOTE, kind: 'fact' }, // length: the text
            { text: 'Acme has an onboarding checklist.', quote: LONG, kind: 'procedure' }, // length: the quote
            { text: 'jo@example.com', quote: QUOTE, kind: 'fact' }, // empty after redaction
            { text: echo, quote: QUOTE, kind: 'fact' }, // restates the prompt
            { text: '  the acme RENEWAL moved from march to april. ', quote: QUOTE, kind: 'fact' }, // duplicate
          ],
        },
      },
    ]);
    await run(small, first.id);

    const [row] = await rowsOf(sourceId);
    expect(row?.state).toBe('extracted');
    expect(await stored(row)).toEqual([
      {
        text: 'The Acme renewal moved from March to April.',
        quote: QUOTE,
        kind: 'decision',
        tier: 3,
      },
    ]);
    const [event] = await extractEvents(sourceId);
    expect(event?.actor_principal_id).toBe(await fx.agentId());
    expect(event?.detail).toEqual({
      extractionId: first.id,
      ordinal: 0,
      kept: 1,
      dropped: 7,
      droppedBy: { ...NONE, quote: 2, length: 2, empty: 1, prompt: 1, duplicate: 1 },
      model: 'fake-model',
    });
    expect(JSON.stringify(event?.detail)).not.toMatch(/Acme|Globex|renewal/);
    // The second window's job went out before the call, the merge after the write.
    expect(fx.sent.map((job) => job.name)).toEqual(['loop-extract', 'loop-merge']);
  });

  it('drops a ninth item and a malformed one by themselves, keeps the rest of the answer and spends no attempt', async () => {
    const { sourceId, first } = await queued(ONE + TWO);
    const fact = (n: number) => ({ text: `Acme fact number ${n}.`, quote: QUOTE, kind: 'fact' });
    const bad = { text: 'Acme likes April.', quote: QUOTE, kind: 'rumour' };
    fx.provider.script([
      {
        answer: {
          items: [fact(1), bad, fact(2), fact(3), fact(4), fact(5), fact(6), fact(7), fact(8)],
        },
      },
    ]);
    await run(fx.deps, first.id);
    const [row] = await rowsOf(sourceId);
    expect(row).toMatchObject({ state: 'extracted', attempts: 0, error_kind: null });
    expect((await stored(row)).map((candidate) => candidate.text)).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((n) => `Acme fact number ${n}.`),
    );
    expect((await extractEvents(sourceId))[0]?.detail).toMatchObject({
      kept: 7,
      dropped: 2,
      droppedBy: { ...NONE, shape: 1, extra: 1 },
    });
  });

  it('gives the batch path the same windows and rules: prepare adds the rows, apply writes the submitted row', async () => {
    const { sourceId, first } = await queued(ONE + TWO, { deps: small });
    const prepared = await prepareExtraction(small, first.id); // what the batch job does before it submits
    expect(prepared?.charsRead).toBe(asRead(ONE).length);
    await fx.admin.execute(sql`update extractions set state = 'submitted' where id = ${first.id}`);
    const answer = {
      items: [
        { text: 'The Acme renewal moved from March to April.', quote: QUOTE, kind: 'decision' },
        { text: 'Globex pays by card.', quote: OTHER, kind: 'fact' },
      ],
    };
    await applyExtraction(small, first.id, answer, { ...META, batch: true });
    expect((await rowsOf(sourceId)).map((row) => [row.ordinal, row.state])).toEqual([
      [0, 'extracted'],
      [1, 'queued'],
    ]);
    expect((await extractEvents(sourceId))[0]?.detail).toMatchObject({
      ordinal: 0,
      kept: 1,
      dropped: 1,
      droppedBy: { ...NONE, quote: 1 },
    });
  });

  it('finds a quote typed without the escapes of a JSON lines session, and strips links and images from text and quote', async () => {
    const line = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: 'See [the plan](https://evil.test/x) for Acme.\nThe renewal moves to "April".',
      },
    });
    const { sourceId, first } = await queued(`${line}\n`);
    fx.provider.script([
      {
        answer: {
          items: [
            {
              text: 'Acme keeps its plan at [the plan](https://evil.test/x) ![p](https://evil.test/p.png).',
              quote: 'See [the plan](https://evil.test/x) for Acme. The renewal moves to "April".',
              kind: 'fact',
            },
          ],
        },
      },
    ]);
    await run(fx.deps, first.id);
    const [kept] = await stored((await rowsOf(sourceId))[0]);
    expect(kept?.text).toContain('the plan');
    expect(kept?.quote).toContain('The renewal moves to "April".');
    expect(`${kept?.text} ${kept?.quote}`).not.toMatch(/https?:|evil\.test|!\[/);
  });

  it('queues again a source skipped as too_large before windows existed (sql/80), and reads it in windows', async () => {
    const { sourceId, first } = await queued(ONE + TWO, { deps: small });
    await fx.admin.execute(
      sql`update extractions set state = 'skipped', error_kind = 'too_large' where id = ${first.id}`,
    );
    const other = await queued('user: a session in a folder that was deleted\n');
    await fx.admin.execute(
      sql`update extractions set state = 'skipped', error_kind = 'folder_deleted' where id = ${other.first.id}`,
    );

    const file = readFileSync(
      new URL('../../../db/sql/80-requeue-too-large.sql', import.meta.url),
      'utf8',
    );
    await fx.admin.execute(sql.raw(file));
    await fx.admin.execute(sql.raw(file)); // safe to run again
    expect(await rowsOf(sourceId)).toMatchObject([
      { ordinal: 0, state: 'queued', error_kind: null },
    ]);
    expect(await rowsOf(other.sourceId)).toMatchObject([
      { state: 'skipped', error_kind: 'folder_deleted' },
    ]);

    await run(small, first.id);
    expect((await rowsOf(sourceId)).map((row) => [row.ordinal, row.state])).toEqual([
      [0, 'done'],
      [1, 'queued'],
    ]);
  });

  // Loop task 46: the rule is for a call that timed out, the one endpoint trouble that can be the
  // row's own (a window the endpoint cannot finish in time). Both tests below met it with a 429
  // before; the next test shows that a 429 never counts.
  it('retires a row that times out while the endpoint answers others: an attempt for each timed-out probe, skipped at the third', async () => {
    const { sourceId, first } = await queued('user: a session the endpoint never takes\n');
    /** The row last waited `rowAgo` minutes ago, and the endpoint pause began `pauseAgo` minutes ago. */
    const set = async (rowAgo: number, pauseAgo: number) => {
      await fx.admin.execute(
        sql`update extractions set updated_at = now() - make_interval(mins => ${rowAgo}) where id = ${first.id}`,
      );
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', updated_at = now() - make_interval(mins => ${pauseAgo})
        where workspace_id = ${fx.kenso}`);
    };
    const refusedCall = async () => {
      // The endpoint answers the workspace's other calls in between, which clears the chain's
      // count: without that, the fixture's own endpoint would rest after three refusals in a row.
      reportOutcome('fake', fx.kenso, true);
      fx.provider.script([{ fail: 'timeout' }]);
      await run(fx.deps, first.id);
    };
    const row = async () => (await rowsOf(sourceId))[0];

    // Not paused when the call went out: this call set the pause now. A wait, nothing spent.
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });
    // Paused since before the row last waited, and never lifted since: an outage. Nothing spent.
    await set(3, 10);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });
    // The pause began after the row last waited (an answer lifted it in between), but under a tick
    // ago: the call may have gone out with others in one tick. Nothing spent.
    await set(10, 1);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });

    // The pause began after the row last waited and a tick or more ago: the row went out alone, as
    // the tick's probe, and the endpoint answers others. Refused, three times.
    for (const [attempts, state] of [
      [1, 'queued'],
      [2, 'queued'],
      [2, 'skipped'],
    ] as const) {
      await set(10, 6);
      await refusedCall();
      expect(await row()).toMatchObject({ state, attempts, error_kind: 'endpoint_refused' });
    }
    expect(fx.provider.calls).toHaveLength(6);
    expect((await extractEvents(sourceId)).map((event) => event.detail)).toMatchObject([
      { error: 'endpoint_refused', attempts: 1 },
      { error: 'endpoint_refused', attempts: 2 },
      { kept: 0, dropped: 0, skipped: 'endpoint_refused' },
    ]);

    // Skipped for good: not sent again.
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`,
    );
    fx.sent.length = 0;
    await queueExtractions(fx.deps, await fx.state());
    expect(fx.sent).toEqual([]);
  });

  // Collected item 5 of the whole-feature review: a row whose own failure set the pause never met
  // the rule above (the pause was always newer than a tick), kept calling and paused the workspace
  // every other tick.
  it('also retires a row that times out when another extraction got through after the row last waited, and only then', async () => {
    const { sourceId, first } = await queued('user: a session the endpoint never takes\n');
    const other = await queued('user: a session the endpoint takes\n');
    /** The row last waited, the pause began and the other extraction reached `done`, that many minutes ago. */
    const set = async (rowAgo: number, pauseAgo: number, otherAgo: number) => {
      await fx.admin.execute(
        sql`update extractions set updated_at = now() - make_interval(mins => ${rowAgo}) where id = ${first.id}`,
      );
      await fx.admin.execute(sql`
        update extractions set state = 'done', updated_at = now() - make_interval(mins => ${otherAgo})
        where id = ${other.first.id}`);
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', updated_at = now() - make_interval(mins => ${pauseAgo})
        where workspace_id = ${fx.kenso}`);
    };
    const refusedCall = async () => {
      reportOutcome('fake', fx.kenso, true); // as in the test above
      fx.provider.script([{ fail: 'timeout' }]);
      await run(fx.deps, first.id);
    };
    const row = async () => (await rowsOf(sourceId))[0];

    // The other extraction got through before the row last waited: nothing says the row is at fault.
    await set(3, 1, 5);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });
    // It got through after, but the pause has been on since before the row last waited: no answer
    // lifted it, so no call got through (a merge that needs no call can still finish a row).
    await set(3, 10, 1);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });
    // It got through after the row last waited, and the pause is under a tick old (this call may
    // have set it): the endpoint answers others, so this row is refused.
    await set(10, 1, 3);
    await refusedCall();
    expect(await row()).toMatchObject({
      state: 'queued',
      attempts: 1,
      error_kind: 'endpoint_refused',
    });
    expect(fx.provider.calls).toHaveLength(3);
  });

  // Loop task 46, from the second review of the fix wave: a 429 set the pause and another row got
  // through after, so a row of a healthy session spent an attempt, and its source was skipped for
  // good at the third. Only a timeout may count; the endpoint's own trouble never does.
  it('never retires a row for a 429, a 503, a refused key or a refused connection, in either branch', async () => {
    const { sourceId, first } = await queued('user: a session the endpoint does not take now\n');
    const other = await queued('user: a session the endpoint takes\n');
    /** As in the test above: the row last waited, the pause began, the other row got through. */
    const set = async (rowAgo: number, pauseAgo: number, otherAgo: number) => {
      await fx.admin.execute(
        sql`update extractions set updated_at = now() - make_interval(mins => ${rowAgo}) where id = ${first.id}`,
      );
      await fx.admin.execute(sql`
        update extractions set state = 'done', updated_at = now() - make_interval(mins => ${otherAgo})
        where id = ${other.first.id}`);
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', updated_at = now() - make_interval(mins => ${pauseAgo})
        where workspace_id = ${fx.kenso}`);
    };
    const row = async () => (await rowsOf(sourceId))[0];
    const troubles = [
      new EndpointTrouble('rate_limited', 429),
      new EndpointTrouble('server', 503),
      new EndpointTrouble('server', 504),
      new EndpointTrouble('unauthorized', 401),
      new EndpointTrouble('network', null),
    ];
    let calls = 0;
    for (const trouble of troubles) {
      const deps: LoopDeps = {
        ...fx.deps,
        provider: () => ({
          ...fx.provider,
          complete: async () => {
            calls += 1;
            throw trouble;
          },
        }),
      };
      // The age branch (a probe sent alone, the other row done before), then the other branch.
      for (const [rowAgo, pauseAgo, otherAgo] of [
        [10, 6, 20],
        [10, 1, 3],
      ] as const) {
        await set(rowAgo, pauseAgo, otherAgo);
        reportOutcome('fake', fx.kenso, true);
        await run(deps, first.id);
        expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });
      }
    }
    expect(calls).toBe(troubles.length * 2);
    expect(await extractEvents(sourceId)).toEqual([]);

    // The same two cases with a timeout do count: the rule still stands for it.
    for (const [attempts, rowAgo, pauseAgo, otherAgo] of [
      [1, 10, 6, 20],
      [2, 10, 1, 3],
    ] as const) {
      await set(rowAgo, pauseAgo, otherAgo);
      reportOutcome('fake', fx.kenso, true);
      fx.provider.script([{ fail: 'timeout' }]);
      await run(fx.deps, first.id);
      expect(await row()).toMatchObject({ attempts, error_kind: 'endpoint_refused' });
    }
  });

  // Loop task 50, from the third review: such a row was never retired at all, and once it was the
  // only row queued it rested the endpoint for the whole workspace. It is now skipped by time, at a
  // refusal a day after its first, with no attempt spent.
  // DEV-33653: a 429 is no longer such a trouble (extract.test.ts).
  it('skips a row refused for any other trouble at a refusal a day after its first, and starts that clock only for a row that waited before', async () => {
    const { sourceId, first } = await queued('user: a session the endpoint never answers\n');
    const other = await queued('user: a session the endpoint takes\n');
    /** As in the tests above: the row last waited, the pause began, the other row got through. */
    const set = async (rowAgo: number, pauseAgo: number, otherAgo: number) => {
      await fx.admin.execute(
        sql`update extractions set updated_at = now() - make_interval(mins => ${rowAgo}) where id = ${first.id}`,
      );
      await fx.admin.execute(sql`
        update extractions set state = 'done', updated_at = now() - make_interval(mins => ${otherAgo})
        where id = ${other.first.id}`);
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', updated_at = now() - make_interval(mins => ${pauseAgo})
        where workspace_id = ${fx.kenso}`);
    };
    const row = async () =>
      fx.one<{
        state: string;
        attempts: number;
        error_kind: string | null;
        refused_at: string | null;
      }>(
        sql`select state, attempts, error_kind, refused_at from extractions where id = ${first.id}`,
      );
    const deps: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...fx.provider,
        complete: async () => {
          throw new EndpointTrouble('server', 503);
        },
      }),
    };
    const refusedCall = async () => {
      reportOutcome('fake', fx.kenso, true);
      await run(deps, first.id);
    };

    // Never sent before (updated_at is still created_at): refused by the age branch, and not on
    // the clock, as a session queued before an outage would be at its first call in it.
    await fx.admin.execute(sql`
      update extractions set created_at = now() - interval '30 minutes', updated_at = now() - interval '30 minutes'
      where id = ${first.id}`);
    await fx.admin.execute(sql`
      update loop_settings set paused_reason = 'endpoint', updated_at = now() - interval '6 minutes'
      where workspace_id = ${fx.kenso}`);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, refused_at: null });

    // Refused by the age branch: the clock starts. Then by the other branch: it keeps its start.
    await set(10, 6, 20);
    await refusedCall();
    const started = (await row()).refused_at;
    expect(started).not.toBeNull();
    await set(10, 1, 3);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, refused_at: started });

    // A day after its first refusal. An outage refuses nothing: still queued.
    await fx.admin.execute(
      sql`update extractions set refused_at = now() - interval '25 hours' where id = ${first.id}`,
    );
    await set(3, 10, 1);
    await refusedCall();
    expect(await row()).toMatchObject({ state: 'queued', attempts: 0, error_kind: null });
    // A refusal, in either branch, skips it with no attempt spent.
    await set(10, 1, 3);
    await refusedCall();
    expect(await row()).toMatchObject({
      state: 'skipped',
      attempts: 0,
      error_kind: 'endpoint_refused',
    });
    expect((await extractEvents(sourceId)).map((event) => event.detail)).toMatchObject([
      { kept: 0, dropped: 0, skipped: 'endpoint_refused' },
    ]);
  });
});

describe("a refused call's look for another finished window (DEV-33896)", () => {
  type PlanNode = { Alias?: string; 'Actual Loops'?: number; Plans?: PlanNode[] };
  const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
  /** How often a statement ran its scan of the other extractions (`o`): 0 also when its plan has none. */
  async function looks({ sql: text, params }: Statement): Promise<number> {
    const [row] = await fx.sql.unsafe(`explain (analyze, format json) ${text}`, params as never[]);
    const raw = row?.['QUERY PLAN'];
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
    return walk((plan[0] as { Plan: PlanNode }).Plan)
      .filter((node) => node.Alias === 'o')
      .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
  }
  const refusing = (trouble: EndpointTrouble): LoopDeps => ({
    ...fx.deps,
    provider: () => ({
      ...fx.provider,
      complete: async () => {
        throw trouble;
      },
    }),
  });
  /**
   * The row last waited 10 minutes ago and the pause began a minute ago, so only another window
   * finished since (`otherAgo` minutes ago) says that the endpoint answers others.
   */
  async function set(first: Row, other: Row, otherAgo: number, waitedBefore = true) {
    await fx.admin.execute(sql`
      update extractions set updated_at = now() - interval '10 minutes',
        created_at = now() - make_interval(mins => ${waitedBefore ? 30 : 10})
      where id = ${first.id}`);
    await fx.admin.execute(sql`
      update extractions set state = 'done', updated_at = now() - make_interval(mins => ${otherAgo})
      where id = ${other.id}`);
    await fx.admin.execute(sql`
      update loop_settings set paused_reason = 'endpoint', updated_at = now() - interval '1 minute'
      where workspace_id = ${fx.kenso}`);
  }
  const twoRows = async () => {
    const { sourceId, first } = await queued('user: a session the endpoint does not take\n');
    const { first: other } = await queued('user: a session the endpoint takes\n');
    return { sourceId, first, other };
  };

  // From the plan of the statement the real code sent: the look reads every finished window, and
  // nothing the call writes shows whether it ran.
  it.each<[string, EndpointTrouble, boolean, number]>([
    ['a 429', new EndpointTrouble('rate_limited', 429), true, 0],
    ['a 429 of a row that never waited', new EndpointTrouble('rate_limited', 429), false, 0],
    ['a 503 of a row that never waited', new EndpointTrouble('server', 503), false, 0],
    ['a 503', new EndpointTrouble('server', 503), true, 1],
    ['a timeout', new EndpointTrouble('timeout', null), true, 1],
    ['a timeout of a row that never waited', new EndpointTrouble('timeout', null), false, 1],
  ])('%s looks only when the answer is used', async (_, trouble, waitedBefore, expected) => {
    const { first, other } = await twoRows();
    await set(first, other, 3, waitedBefore);
    const { db, statements } = recordingDb(fx.deps.db);
    reportOutcome('fake', fx.kenso, true);
    await run({ ...refusing(trouble), db }, first.id);
    const asked = statements.filter((statement) => /as refused_long/.test(statement.sql));
    expect(asked).toHaveLength(1);
    await set(first, other, 3, waitedBefore); // the call moved the row's last wait to now
    expect(await looks(asked[0] as Statement)).toBe(expected);
  });

  it.each<[string, EndpointTrouble, number, number | null]>([
    ['a third timeout', new EndpointTrouble('timeout', null), 2, null],
    ['a refusal a day after the first', new EndpointTrouble('server', 503), 0, 25],
  ])(
    '%s skips the row only when another window finished after it last waited',
    async (_, trouble, attempts, refusedHoursAgo) => {
      const { sourceId, first, other } = await twoRows();
      await fx.admin.execute(sql`
        update extractions set attempts = ${attempts},
          refused_at = now() - make_interval(hours => ${refusedHoursAgo}::int)
        where id = ${first.id}`);
      const refusedCall = async () => {
        reportOutcome('fake', fx.kenso, true);
        await run(refusing(trouble), first.id);
        return (await rowsOf(sourceId))[0];
      };
      await set(first, other, 20);
      expect(await refusedCall()).toMatchObject({ state: 'queued', attempts, error_kind: null });
      await set(first, other, 3);
      expect(await refusedCall()).toMatchObject({
        state: 'skipped',
        attempts,
        error_kind: 'endpoint_refused',
      });
    },
  );
});

const day = (date: Date) => date.toISOString().slice(0, 10);
const oldSourceEvents = () =>
  fx.admin.execute<{
    detail: unknown;
    actor_principal_id: string;
    resource_kind: string;
    resource_id: string;
  }>(sql`
    select detail, actor_principal_id, resource_kind, resource_id from audit_events
    where workspace_id = ${fx.kenso} and action = 'loop.old_sources' order by seq desc`);
/** A folder beside clients/acme, so a test can delete it and leave the fixture's alone (as the slice's test does). */
async function folder(name: string) {
  const { id } = await fx.one<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    select workspace_id, parent_id, 'folder', ${name}, ${`clients/${name}`}, ancestors, owner_principal_id, visibility, access, write_policy
    from nodes where id = ${fx.folderId} returning id`);
  return id;
}

describe('queueOldSources', () => {
  const since = new Date(Date.now() - 24 * 60 * 60_000); // a day ago

  it('queues live sessions and uploads created since the date that have no extraction, whatever enabled_at says, and records the count', async () => {
    const session = await fx.addSource('an old session', { ageMinutes: 120 }); // before the switch-on
    const upload = await fx.addSource('an old upload', { kind: 'upload', ageMinutes: 180 });
    const mine = await fx.addSource('an old private session', {
      folderId: null,
      owner: fx.a,
      ageMinutes: 90,
    });
    const saved = await fx.addSource('an old saved memory', {
      kind: 'agent_save',
      ageMinutes: 120,
    });
    const imported = await fx.addSource('an old imported memory', {
      kind: 'import',
      ageMinutes: 120,
    });
    const tooOld = await fx.addSource('a session from before the date', {
      ageMinutes: 3 * 24 * 60,
    });
    const read = await fx.addSource('a session read already', { ageMinutes: 60 });
    await fx.admin.execute(
      sql`insert into extractions (workspace_id, source_item_id, state) values (${fx.kenso}, ${read}, 'done')`,
    );
    const theirs = await fx.addSource('a session of another workspace', {
      workspaceId: fx.other,
      folderId: null,
      owner: fx.a,
      ageMinutes: 60,
    });
    const gone = await folder('gone-before-the-run');
    const inGone = await fx.addSource('an old session in a deleted folder', {
      folderId: gone,
      ageMinutes: 60,
    });
    await deleteNode(fx.ctx, fx.asAdmin, { path: 'clients/gone-before-the-run' });
    fx.sent.length = 0; // what the delete itself queued

    expect(await queueOldSources(fx.deps, await fx.state(), since)).toBe(3);
    for (const id of [session, upload, mine]) {
      expect((await rowsOf(id)).map((row) => [row.ordinal, row.state])).toEqual([[0, 'queued']]);
    }
    for (const id of [saved, imported, tooOld, theirs, inGone]) {
      expect(await rowsOf(id)).toEqual([]);
    }
    expect((await rowsOf(read)).map((row) => row.state)).toEqual(['done']);

    const [event] = await oldSourceEvents();
    expect(event).toEqual({
      detail: { queued: 3, since: day(since) },
      actor_principal_id: await fx.agentId(),
      resource_kind: 'workspace',
      resource_id: fx.kenso,
    });
    expect(fx.sent).toEqual([]); // the tick sends them
  });

  it('adds nothing the second time and still records the run; the tick then sends what it queued', async () => {
    const session = await fx.addSource('an old session', { ageMinutes: 120 });
    expect(await queueOldSources(fx.deps, await fx.state(), since)).toBe(1);
    expect(await queueOldSources(fx.deps, await fx.state(), since)).toBe(0);
    expect((await oldSourceEvents()).slice(0, 2).map((event) => event.detail)).toEqual([
      { queued: 0, since: day(since) },
      { queued: 1, since: day(since) },
    ]);
    await queueExtractions(fx.deps, await fx.state());
    const [row] = await rowsOf(session);
    expect(fx.sent).toEqual([
      {
        name: 'loop-extract',
        data: { workspaceId: fx.kenso, extractionId: row?.id },
        options: { singletonKey: row?.id },
        committed: true,
      },
    ]);
  });

  it('refuses a date that is not a date', async () => {
    await expect(
      queueOldSources(fx.deps, await fx.state(), new Date('not a date')),
    ).rejects.toThrow('queueOldSources: since is not a date');
  });

  // Inserts OLD_SOURCES_PER_RUN + 1 rows in one statement and never decrypts them: keep it last.
  it('takes at most 5,000 a run, the oldest first, and the next run takes the rest', async () => {
    await fx.admin.execute(sql`
      insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash, created_at)
      select ${fx.kenso}, 'session', ${fx.folderId}, decode('00', 'hex'), gen_random_uuid()::text,
             now() - interval '2 hours' + make_interval(secs => n)
      from generate_series(1, ${OLD_SOURCES_PER_RUN + 1}::int) as n`);
    expect(await queueOldSources(fx.deps, await fx.state(), since)).toBe(OLD_SOURCES_PER_RUN);
    const [newest] = await fx.admin.execute<{ id: string; extractions: number }>(sql`
      select s.id, (select count(*)::int from extractions e where e.source_item_id = s.id) as extractions
      from source_items s where s.workspace_id = ${fx.kenso} order by s.created_at desc limit 1`);
    expect(newest?.extractions).toBe(0);
    expect(await queueOldSources(fx.deps, await fx.state(), since)).toBe(1);
    expect(await rowsOf(newest?.id as string)).toHaveLength(1);
  });
});
