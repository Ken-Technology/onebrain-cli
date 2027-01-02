import { randomUUID } from 'node:crypto';
import { createMemoryObjectClient, createObjectFileStore, log } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { queueSummaries } from '../../src/loop/tick/queue-summaries.ts';
import { BadAnswer, EndpointTrouble } from '../../src/models/errors.ts';
import { readSourceSummary } from '../../src/sources/body.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import {
  conversationOf,
  SUMMARY_KEEP_CHARS,
  storableSummary,
  summarizeSource,
  summaryInput,
} from '../../src/transcripts/summarize.ts';
import type { LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture, recordingDb } from '../loop/helpers.ts';

let fx: LoopFixture;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fx?.close();
});

const SESSION = [
  'user: Fix the sign-in bug in apps/api/src/app.ts for ABC-123.',
  'assistant: I will read the file first.',
  'assistant: [tool Read] {"file_path":"apps/api/src/app.ts"}',
  'tool: export const app = new Hono(); // TOOL-OUTPUT-ONLY',
  'assistant: Fixed the cookie check in apps/api/src/app.ts. Opened #12.',
  '',
].join('\n');
const ANSWER = {
  title: 'Fix the sign-in bug',
  text: 'The person asked to fix the sign-in bug in apps/api/src/app.ts. The assistant fixed the cookie check and opened #12. Ask jo@example.com about the release.',
  refs: ['apps/api/src/app.ts', 'ABC-123', '#12', 'ABC-123'],
};

const on = () => loopFixture({ env: { TRANSCRIPT_RETENTION: 'on' } });
const run = (id: string, deps: LoopDeps = fx.deps) =>
  summarizeSource(deps, { workspaceId: fx.kenso, sourceId: id });
const row = (id: string) =>
  fx.one<{ summary_enc: Uint8Array | null; summary_at: Date | null }>(
    sql`select summary_enc, summary_at from source_items where id = ${id}`,
  );
const summaryOf = async (id: string) => {
  const { summary_enc } = await row(id);
  return fx.admin.transaction((tx) =>
    readSourceSummary(tx, fx.ctx, { id, workspaceId: fx.kenso, summaryEnc: summary_enc }),
  );
};
const usage = () =>
  fx.admin.execute<{ job_kind: string; n: number }>(sql`
    select job_kind, count(*)::int as n from model_usage where workspace_id = ${fx.kenso} group by job_kind`);
const tries = (id: string) =>
  fx.one<{ tried_at: Date | null; tries: number; summary_at: Date | null }>(sql`
    select summary_tried_at as tried_at, summary_tries as tries, summary_at from source_items where id = ${id}`);
/** fx.deps whose model call throws `error` once it went out. The fake's calls keep the request. */
const failing = (error: Error): LoopDeps => ({
  ...fx.deps,
  provider: () => ({
    ...fx.provider,
    async complete(request) {
      fx.provider.calls.push(request);
      throw error;
    },
  }),
});
const events = (id: string) =>
  fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
    select detail from audit_events where action = 'loop.summarize' and resource_id = ${id}`);
/** What an answer does at the end of a call: it lifts the loop's pause for an endpoint. */
const lift = () =>
  fx.admin.execute(
    sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`,
  );
/** The sessions the tick's summary step sends now, in order. */
const sentNow = async (deps: LoopDeps = fx.deps) => {
  fx.sent.length = 0;
  await queueSummaries(deps, await fx.state());
  return fx.sent.filter((job) => job.name === 'loop-summarize').map((j) => String(j.data.sourceId));
};
/** fx.deps whose tick sends at most `tickSources` jobs. */
const few = (tickSources: number): LoopDeps => ({
  ...fx.deps,
  env: { ...fx.deps.env, LOOP_THRESHOLDS: { ...fx.deps.env.LOOP_THRESHOLDS, tickSources } },
});
const DAY = 24 * 60; // in minutes
/** A session held and stored `minutes` ago. */
const storedMinutesAgo = async (minutes: number, text = SESSION) => {
  const id = await fx.addSource(text, { ageMinutes: minutes });
  await fx.admin.execute(sql`update source_items set occurred_at = created_at where id = ${id}`);
  return id;
};
/** The session's whole row but its two try columns, which `tries` reads. */
const restOfRow = async (id: string) =>
  (
    await fx.one<{ rest: Record<string, unknown> }>(sql`
      select to_jsonb(s) - 'summary_tried_at' - 'summary_tries' as rest
        from source_items s where id = ${id}`)
  ).rest;
/** What a call that ran out of time is counted at: it may be billed (models/errors.ts). */
const PAID = { inputTokens: 100, cachedTokens: 0, outputTokens: 10 };
/** A session whose text holds `ALWAYS <word>`: the endpoint of `ticking` fails each call for it. */
const always = (word: '429' | 'timeout') => SESSION.replace('for ABC-123', `ALWAYS ${word}`);
/**
 * The tick and one reader on a clock of the test's own: `tick` runs the tick's first and last step
 * (the first lifts the pause where no window waits), then each job it sent, 2 seconds apart, and
 * ends 5 minutes after it began. Answers how many calls went out for `ALWAYS 429` and `timeout`.
 */
const ticking = (retryAfterMs: number | null = null) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const calls = { '429': 0, timeout: 0 };
  const deps: LoopDeps = {
    ...fx.deps,
    now: () => new Date(),
    provider: () => ({
      ...fx.provider,
      async complete(request, schema) {
        const text = request.messages[0]?.content ?? '';
        if (text.includes('ALWAYS 429')) {
          calls['429']++;
          throw new EndpointTrouble('rate_limited', 429, undefined, { retryAfterMs, headers: {} });
        }
        if (text.includes('ALWAYS timeout')) {
          calls.timeout++;
          throw new EndpointTrouble('timeout', null, PAID);
        }
        fx.provider.script([{ answer: ANSWER }]);
        return fx.provider.complete(request, schema);
      },
    }),
  };
  const tick = async () => {
    const began = Date.now();
    await queueExtractions(deps, await fx.state());
    const ids = await sentNow(deps);
    for (const id of ids) {
      await run(id, deps);
      vi.setSystemTime(Date.now() + 2_000);
    }
    vi.setSystemTime(began + 5 * 60_000);
    return ids;
  };
  return { calls, tick };
};

describe('the conversation the model reads', () => {
  it('keeps what the person and the assistant wrote and the tool calls, and leaves out tool output', () => {
    expect(conversationOf(SESSION, DEFAULT_THRESHOLDS)).toBe(
      [
        'user: [not typed by the person] Fix the sign-in bug in apps/api/src/app.ts for ABC-123.',
        'assistant: I will read the file first.',
        'assistant: [tool Read] {"file_path":"apps/api/src/app.ts"}',
        'assistant: Fixed the cookie check in apps/api/src/app.ts. Opened #12.',
      ].join('\n'),
    );
  });

  it('cuts a long tool call to its first 100 characters', () => {
    const call = `assistant: [tool Bash] {"command":"${'x'.repeat(1_000)}"}`;
    expect(conversationOf(`${call}\n`, DEFAULT_THRESHOLDS)).toBe(`${call.slice(0, 100)} [cut]`);
    const short = 'assistant: [tool Read] {"file_path":"apps/api/src/app.ts"}';
    expect(conversationOf(`${short}\n`, DEFAULT_THRESHOLDS)).toBe(short);
  });

  it('keeps the files, issues and pull requests the cut part of a call names, each once', () => {
    const pad = 'x'.repeat(80);
    const script = `assistant: [tool Bash] {"command":"echo ${pad} && sed -n 1,80p packages/domain/src/loop/extract.ts\\ngh pr view Acme-Technology/billing-app#1044; gh pr view #771 && echo DEV-35567 > notes/today.md. See https://example.com/docs/page.html, v1.2 and a/b"}`;
    const again = `assistant: [tool Bash] {"command":"echo ${pad} && cat packages/domain/src/loop/extract.ts apps/api/src/app.ts"}`;
    expect(conversationOf(`${script}\n${again}\n`, DEFAULT_THRESHOLDS).split('\n')).toEqual([
      `${script.slice(0, 100)} [cut; it also names packages/domain/src/loop/extract.ts Acme-Technology/billing-app#1044 #771 DEV-35567 notes/today.md]`,
      // extract.ts was named by the call before.
      `${again.slice(0, 100)} [cut; it also names apps/api/src/app.ts]`,
    ]);
  });

  it('keeps a path whole that the cut falls in, names nothing twice that a call showed, and at most 6 names a call', () => {
    const path = `/repo/${'packages/'.repeat(12)}file.ts`;
    const edit = `assistant: [tool Edit] {"file_path":"${path}","old_string":"${'a'.repeat(300)}"}`;
    const shown = 'assistant: [tool Read] {"file_path":"docs/shown.md"}';
    const many = `assistant: [tool Bash] {"command":"echo ${'x'.repeat(80)} docs/shown.md ${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `src/f${n}.ts`).join(' ')}"}`;
    expect(conversationOf(`${edit}\n${shown}\n${many}\n`, DEFAULT_THRESHOLDS).split('\n')).toEqual([
      `${edit.slice(0, 100)} [cut; it also names ${path}]`,
      shown,
      `${many.slice(0, 100)} [cut; it also names src/f1.ts src/f2.ts src/f3.ts src/f4.ts src/f5.ts src/f6.ts]`,
    ]);
  });

  it('keeps the first and the last 6,000 tokens of a long conversation', () => {
    const long = `${'a'.repeat(SUMMARY_KEEP_CHARS)}${'b'.repeat(1_000)}${'c'.repeat(SUMMARY_KEEP_CHARS)}`;
    const input = summaryInput(long);
    expect(input.startsWith('a'.repeat(SUMMARY_KEEP_CHARS))).toBe(true);
    expect(input.endsWith('c'.repeat(SUMMARY_KEEP_CHARS))).toBe(true);
    expect(input).toContain('\n[1000 characters left out]\n');
    expect(input).not.toContain('b');
    expect(summaryInput('short')).toBe('short');
  });
});

it('stores an answer redacted, without links, empty refs or repeats, and nothing with no title or text', () => {
  const refs = [
    'DEV-1',
    'https://evil.test/x',
    '',
    'DEV-1',
    ...Array.from({ length: 60 }, (_, i) => `f${i}.ts`),
  ];
  const kept = storableSummary({ title: 'T', text: 'Mail jo@example.com.', refs });
  expect(kept?.text).toBe('Mail [redacted:email].');
  expect(kept?.refs[0]).toBe('DEV-1');
  expect(kept?.refs).not.toContain('https://evil.test/x');
  expect(kept?.refs).toHaveLength(50);
  expect(storableSummary({ title: '', text: 'Some text.', refs: [] })).toBeNull();
  expect(storableSummary({ title: 'T', text: 'https://evil.test/x', refs: [] })).toBeNull();
});

describe('summarizeSource', () => {
  it('makes one call metered as summarize and stores the redacted summary', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    fx.provider.script([{ answer: ANSWER }]);
    await run(id);

    expect(fx.provider.calls).toHaveLength(1);
    const sent = fx.provider.calls[0]?.messages[0]?.content ?? '';
    expect(sent).toContain('Opened #12.');
    expect(sent).not.toContain('TOOL-OUTPUT-ONLY');
    expect(fx.provider.calls[0]?.maxTokens).toBe(1_500);
    expect(await usage()).toEqual([{ job_kind: 'summarize', n: 1 }]);
    expect(await summaryOf(id)).toEqual({
      title: 'Fix the sign-in bug',
      text: 'The person asked to fix the sign-in bug in apps/api/src/app.ts. The assistant fixed the cookie check and opened #12. Ask [redacted:email] about the release.',
      refs: ['apps/api/src/app.ts', 'ABC-123', '#12'],
    });
    expect((await row(id)).summary_at).not.toBeNull();
    expect((await events(id)).map((e) => e.detail)).toEqual([
      { model: 'fake-model', summary: true, refs: 3 },
    ]);
  });

  it('makes no call with the switch off, the loop off or the cap spent', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    fx.provider.script([{ answer: ANSWER }]);
    await run(id, { ...fx.deps, env: { ...fx.deps.env, TRANSCRIPT_RETENTION: 'off' } });

    const { cap } = await fx.one<{ cap: number }>(
      sql`select monthly_cap_cents as cap from loop_settings where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(sql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
      values (${fx.kenso}, 'extract', 'fake', 'fake-model', 0, 0, 0, 1000000)`);
    await run(id);

    // The cap as it was, with nothing spent: only the loop being off holds the call back.
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = ${cap} where workspace_id = ${fx.kenso}`,
    );
    await fx.admin.execute(sql`delete from model_usage where workspace_id = ${fx.kenso}`);
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    await run(id);

    expect(fx.provider.calls).toEqual([]);
    expect((await row(id)).summary_at).toBeNull();
  });

  // Task 23 queues summaries under a leftover cap pause when the month has room: the job lifts it.
  it('lifts a cap pause left from last month when the month has room, and summarizes', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = 'cap' where workspace_id = ${fx.kenso}`,
    );
    fx.provider.script([{ answer: ANSWER }]);
    await run(id);

    expect(fx.provider.calls).toHaveLength(1);
    expect((await summaryOf(id))?.title).toBe('Fix the sign-in bug');
    expect(
      await fx.one(sql`select paused_reason from loop_settings where workspace_id = ${fx.kenso}`),
    ).toEqual({ paused_reason: null });
  });

  it('stamps a session with no conversation done, with no summary and no call', async () => {
    fx = await on();
    const id = await fx.addSource('tool: export const app = new Hono();\n');
    fx.provider.script([{ answer: ANSWER }]);
    await run(id);

    expect(fx.provider.calls).toEqual([]);
    expect(await row(id)).toMatchObject({ summary_enc: null });
    expect((await row(id)).summary_at).not.toBeNull();
    expect(await events(id)).toEqual([]);
  });

  it('passes over an upload, a removed body and a deleted folder', async () => {
    fx = await on();
    fx.provider.script([{ answer: ANSWER }]);
    const upload = await fx.addSource(SESSION, { kind: 'upload' });
    const removed = await fx.addSource(SESSION);
    await fx.admin.execute(
      sql`update source_items set content_removed_at = now() where id = ${removed}`,
    );
    await run(upload);
    const { db, statements } = recordingDb(fx.deps.db);
    await run(removed, { ...fx.deps, db });
    expect(fx.provider.calls).toEqual([]);
    // The first check stops the job: nothing is read or prepared for the model.
    expect(statements.filter((s) => /from source_items/.test(s.sql))).toHaveLength(1);

    // Last: every source of the fixture sits in this folder.
    const gone = await fx.addSource(SESSION);
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${fx.folderId}`);
    await run(gone);
    expect(fx.provider.calls).toEqual([]);
  });

  it('stamps a row whose answer cannot be used, and calls once only', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    fx.provider.script([{ text: 'not json' }, { answer: ANSWER }]);
    await run(id);
    await run(id);

    expect(fx.provider.calls).toHaveLength(1);
    expect(await row(id)).toMatchObject({ summary_enc: null });
    expect((await row(id)).summary_at).not.toBeNull();
    expect(await usage()).toEqual([{ job_kind: 'summarize', n: 1 }]);
    expect((await events(id)).map((e) => e.detail)).toEqual([
      { model: 'fake-model', summary: false, refs: 0, error: 'not_json' },
    ]);
  });

  it('names the model the call went to when MODEL_BY_KIND gives summaries an entry of their own', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    // On the server's default chain: a workspace that chose its entry keeps it for every kind.
    await fx.admin.execute(
      sql`update loop_settings set endpoint = null where workspace_id = ${fx.kenso}`,
    );
    const env = {
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) =>
        entry.name === 'fake-two' ? { ...entry, model: 'small-model' } : entry,
      ),
      MODEL_BY_KIND: { summarize: 'fake-two' },
    };
    fx.provider.script([{ text: 'not json' }]);
    await run(id, { ...fx.deps, env });

    expect((await events(id)).map((e) => e.detail)).toEqual([
      { model: 'small-model', summary: false, refs: 0, error: 'not_json' },
    ]);
  });

  it('makes no call while an erasure runs, stores nothing read before it ended, and stores what it reads after', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    const [erasure] = await fx.admin.execute<{ id: string }>(sql`
      insert into erasures (workspace_id, requested_by, term_kind, state)
      values (${fx.kenso}, ${fx.adminId}, 'email', 'running') returning id`);
    fx.provider.script([{ answer: ANSWER }, { answer: ANSWER }]);
    await run(id);
    expect(fx.provider.calls).toEqual([]);
    expect((await row(id)).summary_at).toBeNull();

    // Finished after this read began: what was read may hold the term.
    await fx.admin.execute(sql`
      update erasures set state = 'done', finished_at = now() + interval '1 minute' where id = ${erasure?.id}`);
    await run(id);
    expect((await row(id)).summary_at).toBeNull();

    await fx.admin.execute(
      sql`update erasures set finished_at = now() - interval '1 minute' where id = ${erasure?.id}`,
    );
    await run(id);
    expect((await summaryOf(id))?.title).toBe('Fix the sign-in bug');
    expect(fx.provider.calls).toHaveLength(2);
  });

  it('reads a body kept in the transcripts store, and waits when the store does not hold it', async () => {
    fx = await on();
    const store = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
    const stored = async (put: boolean) => {
      const id = randomUUID();
      const blob = randomUUID();
      await fx.admin.transaction(async (tx) => {
        const bytes = await encryptField(
          tx,
          fx.ctx,
          fx.kenso,
          'source_items.content_enc',
          id,
          SESSION,
        );
        if (put) await store.put(transcriptKey(fx.kenso, blob), bytes);
        await tx.execute(sql`
          insert into source_items (id, workspace_id, kind, folder_node_id, content_enc, content_blob, content_bytes, content_hash)
          values (${id}, ${fx.kenso}, 'session', ${fx.folderId}, null, ${blob}, ${bytes.length}, ${randomUUID()})`);
      });
      return id;
    };
    const inStore = await stored(true);
    const missing = await stored(false);
    fx.provider.script([{ answer: ANSWER }]);

    await run(missing, { ...fx.deps, transcripts: store });
    await run(inStore, fx.deps); // this process has no transcripts store
    expect(fx.provider.calls).toEqual([]);
    expect((await row(missing)).summary_at).toBeNull();

    await run(inStore, { ...fx.deps, transcripts: store });
    expect(fx.provider.calls).toHaveLength(1);
    expect((await summaryOf(inStore))?.refs).toContain('ABC-123');
  });

  it('records a try that is not counted when the store does not hold the body or the request is refused', async () => {
    fx = await on();
    const store = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
    const missing = await fx.addSource(SESSION);
    await fx.admin.execute(
      sql`update source_items set content_enc = null, content_blob = ${randomUUID()} where id = ${missing}`,
    );
    await run(missing, { ...fx.deps, transcripts: store });
    expect(fx.provider.calls).toEqual([]);
    expect(await tries(missing)).toMatchObject({ tries: 0, summary_at: null });
    expect((await tries(missing)).tried_at).not.toBeNull();

    const refused = await fx.addSource(SESSION);
    await run(refused, failing(new BadAnswer('bad_request')));
    expect(fx.provider.calls).toHaveLength(1);
    expect(await tries(refused)).toMatchObject({ tries: 0, summary_at: null });
    expect((await tries(refused)).tried_at).not.toBeNull();
    expect(await events(refused)).toEqual([]);
  });

  it('counts a call that ran out of time and waits, and never stamps the row done for a try', async () => {
    fx = await on();
    const fresh = await fx.addSource(SESSION);
    const twice = await fx.addSource(SESSION);
    await fx.admin.execute(sql`update source_items set summary_tries = 2 where id = ${twice}`);
    const warned = vi.spyOn(log, 'warn');
    // A timeout is a wait for the endpoint (models/call.ts) that may be billed: counted.
    fx.provider.script([{ fail: 'timeout' }, { fail: 'timeout' }]);
    await expect(run(fresh)).resolves.toBeUndefined();
    expect(await tries(fresh)).toMatchObject({ tries: 1, summary_at: null });
    expect((await tries(fresh)).tried_at).not.toBeNull();

    // Its third counted try leaves the row waiting: the tick waits longer, and nothing gives up.
    // An answer in between lifted the first timeout's pause, so this call meets the trouble itself.
    await lift();
    await expect(run(twice)).resolves.toBeUndefined();
    expect(await tries(twice)).toMatchObject({ tries: 3, summary_at: null });
    expect(fx.provider.calls).toHaveLength(2);
    expect(await events(fresh)).toEqual([]);
    expect(await events(twice)).toEqual([]);
    // Ids, what failed and the count only: never the session. The endpoint's own line comes once for
    // the two calls (models/trouble-log.ts: one in 30 seconds), before the summary's.
    expect(warned.mock.calls).toEqual([
      [
        'A model call failed at its endpoint',
        {
          workspaceId: fx.kenso,
          endpoint: 'fake',
          jobKind: 'summarize',
          kind: 'timeout',
          status: null,
          retryAfterSeconds: null,
          rateLimits: {},
          failedSinceLastLine: 0,
        },
      ],
      [
        'A session summary failed after its model call',
        { workspaceId: fx.kenso, sourceId: fresh, error: 'timeout', tries: 1 },
      ],
      [
        'A session summary failed after its model call',
        { workspaceId: fx.kenso, sourceId: twice, error: 'timeout', tries: 3 },
      ],
    ]);
  });

  it('counts a try whose paid answer could not be stored, and does not throw', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    const warned = vi.spyOn(log, 'warn');
    // The data key read with the body expires during the call, and the key store is out of reach
    // after it: settle cannot seal the summary.
    vi.useFakeTimers({ toFake: ['Date'] });
    const keys = fx.deps.keys;
    let reachable = true;
    const deps: LoopDeps = {
      ...fx.deps,
      keys: {
        wrap: (workspaceId, key) => keys.wrap(workspaceId, key),
        unwrap: (workspaceId, wrapped, ref) =>
          reachable
            ? keys.unwrap(workspaceId, wrapped, ref)
            : Promise.reject(new Error('The key store is out of reach')),
        revoke: (workspaceId) => keys.revoke(workspaceId),
        keyRef: () => keys.keyRef(),
      },
      provider: (endpoint, key) => {
        const provider = fx.deps.provider(endpoint, key);
        return {
          ...provider,
          async complete(request, schema) {
            const answer = await provider.complete(request, schema);
            reachable = false;
            vi.setSystemTime(Date.now() + 6 * 60_000);
            return answer;
          },
        };
      },
    };
    fx.provider.script([{ answer: ANSWER }]);
    await expect(run(id, deps)).resolves.toBeUndefined();

    expect(fx.provider.calls).toHaveLength(1);
    expect(await usage()).toEqual([{ job_kind: 'summarize', n: 1 }]);
    expect(await tries(id)).toMatchObject({ tries: 1, summary_at: null });
    expect((await tries(id)).tried_at).not.toBeNull();
    expect(await events(id)).toEqual([]);
    expect(warned.mock.calls).toEqual([
      [
        'A session summary failed after its model call',
        { workspaceId: fx.kenso, sourceId: id, error: 'Error', tries: 1 },
      ],
    ]);
  });

  it('counts a try whose paid unusable answer could not be stamped, and does not throw', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    const warned = vi.spyOn(log, 'warn');
    // The stamp of a row done (source_set_summary) fails; a try's write does not touch summary_at.
    await fx.admin.execute(
      sql.raw(`create function test_no_stamp() returns trigger language plpgsql as $$
        begin raise exception 'test no stamp'; end $$`),
    );
    await fx.admin.execute(
      sql.raw(`create trigger test_no_stamp before update of summary_at on source_items
        for each row when (new.summary_at is not null) execute function test_no_stamp()`),
    );
    fx.provider.script([{ text: 'not json' }]);
    await expect(run(id)).resolves.toBeUndefined();

    expect(fx.provider.calls).toHaveLength(1);
    expect(await usage()).toEqual([{ job_kind: 'summarize', n: 1 }]);
    expect(await tries(id)).toMatchObject({ tries: 1, summary_at: null });
    expect((await tries(id)).tried_at).not.toBeNull();
    expect(await events(id)).toEqual([]);
    expect(warned.mock.calls).toEqual([
      [
        'A session summary failed after its model call',
        { workspaceId: fx.kenso, sourceId: id, error: 'Error', tries: 1 },
      ],
    ]);
  });

  it('records no try for an error before the call', async () => {
    fx = await on();
    const id = await fx.addSource(SESSION);
    // An error before the call goes out throws, as before, and the queue retries the job.
    const broken: LoopDeps = {
      ...fx.deps,
      provider: () => {
        throw new TypeError('no provider');
      },
    };
    await expect(run(id, broken)).rejects.toThrow('no provider');
    expect(await tries(id)).toEqual({ tried_at: null, tries: 0, summary_at: null });
  });

  it('records a try that is not counted when the endpoint turns the call away, and the tick waits a day', async () => {
    fx = await on();
    const server = await fx.addSource(SESSION);
    const refused = await fx.addSource(SESSION);
    // A 5xx and a refused key are waits for the endpoint that nothing was billed for: not counted.
    fx.provider.script([{ fail: 'server' }, { fail: 'unauthorized' }]);
    await expect(run(server)).resolves.toBeUndefined();
    await lift();
    await expect(run(refused)).resolves.toBeUndefined();
    expect(fx.provider.calls).toHaveLength(2);
    for (const id of [server, refused]) {
      expect(await tries(id)).toMatchObject({ tries: 0, summary_at: null });
      expect((await tries(id)).tried_at).not.toBeNull();
      expect(await events(id)).toEqual([]);
    }

    // Once the endpoint's pause lifts, the tick sends a session never tried, not these two.
    await lift();
    const untried = await fx.addSource(SESSION);
    expect(await sentNow()).toEqual([untried]);

    // A day later they go again.
    await fx.admin.execute(sql`
      update source_items set summary_tried_at = now() - interval '25 hours'
       where id in (${server}, ${refused})`);
    expect((await sentNow()).sort()).toEqual([server, refused, untried].sort());
  });

  describe('a call the endpoint turns away for its own reasons (DEV-34003)', () => {
    it('records no try for a 429: the tick sends nothing while it waits, then the session where it stood', async () => {
      fx = await on();
      const older = await storedMinutesAgo(30);
      const limited = await storedMinutesAgo(10);
      fx.provider.script([{ fail: 'rate_limited' }, { answer: ANSWER }]);
      await expect(run(limited)).resolves.toBeUndefined();
      expect(fx.provider.calls).toHaveLength(1);
      expect(await tries(limited)).toEqual({ tried_at: null, tries: 0, summary_at: null });
      expect(await events(limited)).toEqual([]);

      // The 429 paused the loop for its endpoint: no call is sent while it holds.
      expect(await sentNow()).toEqual([]);

      // Another call's answer lifts it: the session goes again fresh, behind the newer one only.
      await lift();
      const newer = await storedMinutesAgo(1);
      expect(await sentNow()).toEqual([newer, limited, older]);
      await run(limited);
      expect(fx.provider.calls).toHaveLength(2);
      expect((await summaryOf(limited))?.title).toBe('Fix the sign-in bug');
    });

    it('makes no call while the endpoint rests after 429s in a row, and records nothing for it', async () => {
      fx = await on();
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push(await fx.addSource(SESSION));
      fx.provider.script([
        { fail: 'rate_limited' },
        { fail: 'rate_limited' },
        { fail: 'rate_limited' },
        { answer: ANSWER },
      ]);
      for (const id of ids) await expect(run(id)).resolves.toBeUndefined();
      // fallbackFailures (3) 429s in a row rest the endpoint (models/chain.ts): the fourth job
      // waits without a call, and reads no body.
      expect(fx.provider.calls).toHaveLength(3);
      for (const id of ids) {
        expect(await tries(id)).toEqual({ tried_at: null, tries: 0, summary_at: null });
      }
    });

    it('sends again after a 429 in its place: behind the fresh ones and the stored ones nearer their removal', async () => {
      fx = await on();
      const sooner = await storedMinutesAgo(170 * DAY);
      const later = await storedMinutesAgo(100 * DAY);
      fx.provider.script([{ fail: 'rate_limited' }]);
      await run(later);
      await lift();
      const fresh = await storedMinutesAgo(1);
      expect(await sentNow(few(2))).toEqual([fresh, sooner]);
      expect(await sentNow()).toEqual([fresh, sooner, later]);
    });

    it('lets a session the endpoint always answers 429 take its own place twice, then sets it aside for a day', async () => {
      fx = await on();
      const limited = await storedMinutesAgo(1); // the newest: first in the line
      const second = await storedMinutesAgo(10);
      const third = await storedMinutesAgo(20);
      const tick = async () => {
        const ids = await sentNow(few(2));
        for (const id of ids) await run(id);
        return ids;
      };
      // Its 429 pauses the loop for the endpoint; the next session's answer lifts the pause.
      fx.provider.script([{ fail: 'rate_limited' }, { answer: ANSWER }]);
      expect(await tick()).toEqual([limited, second]);
      expect(await tries(limited)).toEqual({ tried_at: null, tries: 0, summary_at: null });
      fx.provider.script([{ fail: 'rate_limited' }, { answer: ANSWER }]);
      expect(await tick()).toEqual([limited, third]);
      expect((await row(second)).summary_at).not.toBeNull();
      expect((await row(third)).summary_at).not.toBeNull();

      // The second 429 in a row is a try that is not counted: the tick leaves it out for a day.
      expect(await tries(limited)).toMatchObject({ tries: 0, summary_at: null });
      expect((await tries(limited)).tried_at).not.toBeNull();
      expect(await tick()).toEqual([]);
      await fx.admin.execute(sql`
        update source_items set summary_tried_at = now() - interval '25 hours' where id = ${limited}`);
      expect(await sentNow()).toEqual([limited]);
    });

    it.each([
      ['no Retry-After', null],
      ['Retry-After 60 s', 60_000],
    ])(
      'gets every session behind three always answered 429 summarized, one reader, %s',
      async (_, retryAfterMs) => {
        fx = await on();
        // Nearest their removal date first: the three stand at the head of the stored backlog.
        const stuck = [];
        for (const days of [90, 89, 88])
          stuck.push(await storedMinutesAgo(days * DAY, always('429')));
        const ordinary = [];
        for (const days of [50, 49, 48, 47]) ordinary.push(await storedMinutesAgo(days * DAY));
        const { calls, tick } = ticking(retryAfterMs);

        // Three 429s in a row rest the endpoint, and the jobs right behind them drain without a call.
        // With no answer since, one more 429 rests it again: a tick calls for one of the three, which
        // records its second failure and leaves the line, until the sessions behind come first.
        expect(await tick()).toEqual([...stuck, ...ordinary]);
        expect(calls['429']).toBe(3);
        for (let left = 3; left > 0; left--)
          expect(await tick()).toEqual([...stuck.slice(-left), ...ordinary]);
        expect(await tick()).toEqual(ordinary);
        for (const id of ordinary) expect((await row(id)).summary_at).not.toBeNull();
        expect(await tick()).toEqual([]);
        expect(calls['429']).toBe(6);
      },
    );

    it('pays at most twice for a session that always times out behind one always answered 429, then counts a try', async () => {
      fx = await on();
      const limited = await storedMinutesAgo(90 * DAY, always('429'));
      const slow = await storedMinutesAgo(89 * DAY, always('timeout'));
      const { calls, tick } = ticking();
      // Each tick a new session goes first and its answer lifts the pause; then the 429 pauses the
      // loop again right before the timeout, whose call goes out while the endpoint is down.
      const sent = [];
      for (let i = 0; i < 4; i++) {
        const fresh = await storedMinutesAgo(60);
        const ids = await tick();
        expect(ids[0]).toBe(fresh);
        expect((await row(fresh)).summary_at).not.toBeNull();
        sent.push(ids.slice(1));
      }
      expect(calls).toEqual({ '429': 2, timeout: 2 });
      expect(sent).toEqual([[limited, slow], [limited, slow], [], []]);
      expect(await tries(slow)).toMatchObject({ tries: 1, summary_at: null });
      expect((await tries(slow)).tried_at).not.toBeNull();
    });

    // What main stores for the first such failure: the time, a count of one for a timeout and of
    // none for a 429, and nothing else of the row.
    it.each([
      ['a 429', 'rate_limited', 0],
      ['a timeout while the endpoint was already down', 'timeout', 1],
    ] as const)('records the second failure in a row as a try: %s', async (_, kind, counted) => {
      fx = await on();
      const id = await fx.addSource(SESSION);
      await fx.admin.execute(sql`update source_items set summary_tries = 2 where id = ${id}`);
      const before = await restOfRow(id);
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now() - interval '1 minute'
         where workspace_id = ${fx.kenso}`);
      const warned = vi.spyOn(log, 'warn');
      const lines = () =>
        warned.mock.calls.filter(([m]) => m === 'A session summary failed after its model call');
      const trouble = new EndpointTrouble(kind, null, kind === 'timeout' ? PAID : undefined);

      await run(id, failing(trouble));
      expect(await tries(id)).toEqual({ tried_at: null, tries: 2, summary_at: null });
      expect(lines()).toEqual([]);

      await run(id, failing(trouble));
      expect(fx.provider.calls).toHaveLength(2);
      const stored = await fx.one<{ tries: number; just_now: boolean }>(sql`
        select summary_tries as tries, summary_tried_at > now() - interval '1 minute' as just_now
          from source_items where id = ${id}`);
      expect(stored).toEqual({ tries: 2 + counted, just_now: true });
      expect(await restOfRow(id)).toEqual(before);
      expect(await events(id)).toEqual([]);
      expect(lines().map(([, fields]) => fields)).toEqual(
        counted ? [{ workspaceId: fx.kenso, sourceId: id, error: 'timeout', tries: 3 }] : [],
      );
    });

    it('makes the next failure free again after an answer between the two', async () => {
      fx = await on();
      const id = await fx.addSource(SESSION);
      fx.provider.script([
        { fail: 'rate_limited' },
        { answer: ANSWER },
        { fail: 'rate_limited' },
        { fail: 'rate_limited' },
      ]);
      await run(id);
      // An erasure that ended after the body was read refuses the summary, so the session waits on.
      await fx.admin.execute(sql`
        insert into erasures (workspace_id, requested_by, term_kind, state, finished_at)
        values (${fx.kenso}, ${fx.adminId}, 'email', 'done', now() + interval '1 hour')`);
      await run(id);
      expect(fx.provider.calls).toHaveLength(2);
      expect((await row(id)).summary_at).toBeNull();

      await run(id);
      expect(await tries(id)).toEqual({ tried_at: null, tries: 0, summary_at: null });
      await run(id);
      expect((await tries(id)).tried_at).not.toBeNull();
      expect(fx.provider.calls).toHaveLength(4);
    });

    it('makes the next failure free again after a recorded try, and a day after a free one', async () => {
      fx = await on();
      const recorded = await fx.addSource(SESSION);
      const longAgo = await fx.addSource(SESSION);
      const limited = failing(new EndpointTrouble('rate_limited', 429));
      const triedAt = async (id: string) => (await tries(id)).tried_at;
      const forget = (id: string) =>
        fx.admin.execute(sql`update source_items set summary_tried_at = null where id = ${id}`);
      const start = fx.clock.now.getTime();
      const at = (minutes: number) => {
        fx.clock.now = new Date(start + minutes * 60_000);
      };

      await run(recorded, limited);
      at(5);
      await run(recorded, limited);
      expect(await triedAt(recorded)).not.toBeNull();
      await forget(recorded);
      at(10);
      await run(recorded, limited);
      expect(await triedAt(recorded)).toBeNull();

      // A session that comes back only a day later is forgotten by then, so the memory of them
      // holds a day's at most.
      at(30);
      await run(longAgo, limited);
      at(30 + DAY - 1);
      await run(longAgo, limited);
      expect(await triedAt(longAgo)).not.toBeNull();
      await forget(longAgo);
      at(30 + DAY);
      await run(longAgo, limited);
      at(30 + 2 * DAY);
      await run(longAgo, limited);
      expect(await triedAt(longAgo)).toBeNull();
    });

    it('records a failure during an outage that an answer ended before the try was written', async () => {
      fx = await on();
      const id = await fx.addSource(SESSION);
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now() - interval '1 minute'
         where workspace_id = ${fx.kenso}`);
      // Another call's answer lifts the pause after this call's own failure found it still there:
      // between the two transactions, right before the second. endpoint_failed_at stays as it was.
      const { db: recorded, statements } = recordingDb(fx.deps.db);
      let lifted = 0;
      const db = new Proxy(recorded, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== 'transaction') return value;
          return async (...args: Parameters<typeof target.transaction>) => {
            if (!lifted && statements.some((s) => /set paused_reason = 'endpoint'/.test(s.sql))) {
              lifted++;
              await lift();
            }
            return target.transaction(...args);
          };
        },
      });
      await run(id, { ...failing(new EndpointTrouble('timeout')), db });
      expect(lifted).toBe(1);
      expect(await tries(id)).toMatchObject({ tries: 1, summary_at: null });
      expect((await tries(id)).tried_at).not.toBeNull();
    });

    it('records no try for a timeout or a 5xx whose call went out while the endpoint was already down', async () => {
      fx = await on();
      const timedOut = await fx.addSource(SESSION);
      const server = await fx.addSource(SESSION);
      // Another call's failure paused the loop a minute ago, and no answer lifted the pause since.
      await fx.admin.execute(sql`
        update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now() - interval '1 minute'
         where workspace_id = ${fx.kenso}`);
      const warned = vi.spyOn(log, 'warn');
      fx.provider.script([{ fail: 'timeout' }, { fail: 'server' }]);
      await expect(run(timedOut)).resolves.toBeUndefined();
      await expect(run(server)).resolves.toBeUndefined();
      expect(fx.provider.calls).toHaveLength(2);
      for (const id of [timedOut, server]) {
        expect(await tries(id)).toEqual({ tried_at: null, tries: 0, summary_at: null });
      }
      // The endpoint's own lines only: no summary was counted as failed.
      expect(warned.mock.calls.map(([message]) => message)).not.toContain(
        'A session summary failed after its model call',
      );

      expect(await sentNow()).toEqual([]);
      await lift();
      expect((await sentNow()).sort()).toEqual([timedOut, server].sort());
    });

    it('still sets aside a session refused for its length or what it holds: not sent again at the next tick', async () => {
      fx = await on();
      const tooLong = await fx.addSource(SESSION);
      const refused = await fx.addSource(SESSION);
      // 400, 413 or 422: the same request fails the same way again. A refusal that came back 200
      // was paid for, and the row is done with no summary.
      await run(tooLong, failing(new BadAnswer('bad_request')));
      const paid = { inputTokens: 100, cachedTokens: 0, outputTokens: 10 };
      await run(refused, failing(new BadAnswer('refused', paid)));
      expect(await tries(tooLong)).toMatchObject({ tries: 0, summary_at: null });
      expect((await tries(tooLong)).tried_at).not.toBeNull();
      expect((await row(refused)).summary_at).not.toBeNull();
      expect(await sentNow()).toEqual([]);
      expect(fx.provider.calls).toHaveLength(2);
    });
  });

  it("records a try only on a waiting session of the loop's own workspace", async () => {
    fx = await on();
    const tried = (id: string, counted: boolean) =>
      withLoop(fx.deps.db, fx.kenso, (tx) =>
        tx.execute<{ tries: number | null }>(
          sql`select source_summary_tried(${id}::uuid, ${counted}) as tries`,
        ),
      );
    const mine = await fx.addSource(SESSION);
    expect(await tried(mine, true)).toEqual([{ tries: 1 }]);
    expect(await tried(mine, false)).toEqual([{ tries: 1 }]);

    const theirs = await fx.addSource(SESSION, {
      workspaceId: fx.other,
      folderId: null,
      owner: fx.a,
    });
    const done = await fx.addSource(SESSION);
    await fx.admin.execute(sql`update source_items set summary_at = now() where id = ${done}`);
    const upload = await fx.addSource(SESSION, { kind: 'upload' });
    for (const id of [theirs, done, upload]) {
      expect(await tried(id, true)).toEqual([{ tries: null }]);
      expect(await tries(id)).toMatchObject({ tried_at: null, tries: 0 });
    }
  });

  it('writes and checks erasures through definer functions only the loop may call', async () => {
    fx = await on();
    const fns = await fx.admin.execute(sql`
      select p.proname, p.prosecdef, p.proconfig,
             has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('source_set_summary', 'loop_erasure_open', 'source_summary_tried')
       order by p.proname`);
    const definer = {
      prosecdef: true,
      proconfig: ['search_path=public, pg_temp'],
      open: false,
      loop: true,
      app: false,
      worker: false,
    };
    expect(fns.map((fn) => ({ ...fn }))).toEqual([
      { proname: 'loop_erasure_open', ...definer },
      { proname: 'source_set_summary', ...definer },
      { proname: 'source_summary_tried', ...definer },
    ]);
  });
});
