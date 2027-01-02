// DEV-35567: an extraction row names its window by ordinal only, so every row of a source must be
// cut with the same numbers. A row keeps them (extractions.cut) from the day its source was queued,
// and a row from before the column is read with the cut of that time. Else a change of the
// defaults, or of LOOP_THRESHOLDS, moves the windows of a source whose rows still wait: what lies
// between the window one row read and the window the next one reads is never read.
import { loadEnv } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyExtraction, prepareExtraction, runExtraction } from '../../src/loop/extract.ts';
import { queueOldSources } from '../../src/loop/old-sources.ts';
import { extractPrompt } from '../../src/loop/prompts/extract.ts';
import { runSource } from '../../src/loop/queue-source.ts';
import { cutBefore, cutNow, DEFAULT_THRESHOLDS, thresholds } from '../../src/loop/thresholds.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { cutWindows } from '../../src/loop/windows.ts';
import type { LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

/** The cut before DEV-35567, written out: tool output and every tool call over 2,000, 500 kept at each end. */
const BEFORE = { windowTokens: 12_000, toolOutputMax: 2_000, toolOutputKeep: 500 };
/** The cut of 533475f70, written out: what a row queued today keeps. */
const TODAY = {
  windowTokens: 12_000,
  toolOutputMax: 1_500,
  toolOutputKeep: 500,
  toolCallMax: 2_000,
  toolOutputEnd: 100,
  toolCommandKeep: 120,
};

const said = (role: string, content: unknown) =>
  `${JSON.stringify({ type: role, sessionId: 's-cut', message: { role, content } })}\n`;
/** A sentence in the middle of turn k's tool output: the earlier cut keeps it, today's leaves it out. */
const note = (k: number) => `the night crew at depot ${k} signs for pallets at gate ${k}`;
/**
 * One turn of a Claude Code session that today's cut reads shorter than the earlier one: a command
 * of one line over toolCommandKeep, and tool output between today's toolOutputMax and the earlier.
 */
const turn = (k: number) =>
  [
    said('user', `Fact ${k}: depot ${k} closes on day ${k}.`),
    said('assistant', [
      {
        type: 'tool_use',
        id: `t${k}`,
        name: 'Bash',
        input: { command: `stock report --depot ${k} ${'--verbose '.repeat(28)}` },
      },
    ]),
    said('user', [
      {
        type: 'tool_result',
        tool_use_id: `t${k}`,
        content: `Depot ${k} report. ${'Row checked. '.repeat(60)}${note(k)}. ${'Row checked. '.repeat(70)}End of report ${k}.`,
      },
    ]),
  ].join('');
const TURNS = 120;
const SESSION = Array.from({ length: TURNS }, (_, k) => turn(k)).join('');
const before = cutWindows({ kind: 'session', text: SESSION }, BEFORE);
// The call of 533475f70: the thresholds of the server, whole.
const today = cutWindows({ kind: 'session', text: SESSION }, DEFAULT_THRESHOLDS);
/** The turns whose first message a window holds. */
const factsOf = (window: string) =>
  [...window.matchAll(/^user: Fact (\d+):/gm)].map((match) => Number(match[1]));
/** What one call holds of the session, as extractPrompt wrote it. */
const sentTo = (calls: LoopFixture['provider']['calls']) =>
  calls.map((call) => ({ system: call.system, user: call.messages[0]?.content }));
const promptsOf = (windows: string[]) => windows.map((window) => extractPrompt('session', window));

describe('the numbers a source is cut with', () => {
  it('today: the six thresholds cutWindows reads, so a row that keeps them is cut as the server cuts', () => {
    expect(cutNow(loadEnv({}))).toEqual(TODAY);
    expect(cutWindows({ kind: 'session', text: SESSION }, cutNow(loadEnv({})))).toEqual(today);
    const set = { windowTokens: 3_000, toolOutputMax: 900, toolCallMax: 700, toolCommandKeep: 60 };
    const env = loadEnv({ LOOP_THRESHOLDS: JSON.stringify(set) });
    expect(cutNow(env)).toEqual({ ...TODAY, ...set });
    expect(cutWindows({ kind: 'session', text: SESSION }, cutNow(env))).toEqual(
      cutWindows({ kind: 'session', text: SESSION }, thresholds(env)),
    );
  });

  it('before rows kept theirs: one toolOutputMax of 2,000 for output and calls, both ends alike, a command whole', () => {
    expect(cutBefore(loadEnv({}))).toEqual(BEFORE);
    // Only the names that existed then count: what the setting says of the new ones came later.
    const set = { toolOutputMax: 900, toolCallMax: 700, toolOutputEnd: 50, toolCommandKeep: 60 };
    expect(cutBefore(loadEnv({ LOOP_THRESHOLDS: JSON.stringify(set) }))).toEqual({
      ...BEFORE,
      toolOutputMax: 900,
    });

    const command = `stock report ${'--verbose '.repeat(28)}`;
    const session = [
      said('user', 'Count the stock.'),
      said('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }]),
      said('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'a'.repeat(1_800) }]),
      said('user', [
        {
          type: 'tool_result',
          tool_use_id: 't2',
          content: `${'b'.repeat(600)}${'c'.repeat(1_000)}${'d'.repeat(600)}`,
        },
      ]),
    ].join('');
    expect(cutWindows({ kind: 'session', text: session }, BEFORE)).toEqual([
      [
        'user: Count the stock.\n',
        `assistant: [tool Bash] ${JSON.stringify({ command })}\n`,
        `tool: ${'a'.repeat(1_800)}\n`,
        `tool: ${'b'.repeat(494)}\n[tool output cut: 1207 characters]\n${'d'.repeat(499)}\n`,
      ].join(''),
    ]);
    // Today's cut of the same session, for the difference: the command and both outputs are cut.
    const [now = ''] = cutWindows({ kind: 'session', text: session }, TODAY);
    expect(now).toContain('[tool call cut: ');
    expect(now.match(/\[tool output cut: /g)).toHaveLength(2);
  });

  it('the session of these tests has windows that today start later than the earlier ones ended', () => {
    expect(before.length).toBeGreaterThan(today.length);
    expect(today.length).toBeGreaterThan(1);
    const readBefore = factsOf(before[0] ?? '');
    const second = factsOf(today[1] ?? '');
    // Read with today's cut after window 0 was read with the earlier one, these turns are in no window.
    expect((second[0] ?? 0) - (readBefore.at(-1) ?? 0)).toBeGreaterThan(1);
  });
});

describe('the rows of a source', () => {
  let fx: LoopFixture;
  /** The fixture's deps after an operator changed LOOP_THRESHOLDS. */
  let changed: LoopDeps;

  type Row = {
    id: string;
    ordinal: number;
    state: string;
    error_kind: string | null;
    cut: Record<string, number> | null;
  };
  const rowsOf = (sourceId: string) =>
    fx.admin.execute<Row>(sql`
      select id, ordinal, state, error_kind, cut from extractions
      where source_item_id = ${sourceId} order by ordinal`);
  const run = (deps: LoopDeps, row: Row | undefined) =>
    runExtraction(deps, { workspaceId: fx.kenso, extractionId: row?.id as string });
  /**
   * The rows as a server from before the column left them when the change arrived: window 0 read,
   * a row for each further window of the earlier cut, still queued, and no cut on any of them.
   */
  const inFlight = async () => {
    const sourceId = await fx.addSource(SESSION);
    await fx.admin.execute(sql`
      insert into extractions (workspace_id, source_item_id, ordinal, state)
      select ${fx.kenso}::uuid, ${sourceId}::uuid, n::int,
             case when n = 0 then 'done' else 'queued' end
      from generate_series(0, ${before.length - 1}::int) n`);
    return sourceId;
  };

  beforeAll(async () => {
    fx = await loopFixture();
    changed = {
      ...fx.deps,
      env: loadEnv({
        EMBEDDINGS: 'fake',
        MODEL_ENDPOINTS: JSON.stringify(fx.deps.env.MODEL_ENDPOINTS),
        MODEL_DEFAULT: 'fake',
        MODEL_ALLOW_PRIVATE: 'true',
        LOOP_THRESHOLDS: JSON.stringify({ windowTokens: 3_000, toolOutputMax: 300 }),
      }),
    };
  });
  afterAll(() => fx?.close());
  beforeEach(async () => {
    await fx.admin.execute(sql`delete from source_items where workspace_id = ${fx.kenso}`);
    await fx.admin.execute(sql`
      update loop_settings set paused_reason = null, enabled_at = now() - interval '1 minute'
      where workspace_id = ${fx.kenso}`);
    fx.sent.length = 0;
    fx.provider.calls.length = 0;
    fx.provider.script([]);
  });

  it('whose window 0 was read under the earlier cut: the further rows read the earlier windows, so no message is lost and no row skipped', async () => {
    const sourceId = await inFlight();
    for (const row of (await rowsOf(sourceId)).slice(1)) await run(fx.deps, row);

    expect((await rowsOf(sourceId)).map((row) => [row.ordinal, row.state, row.error_kind])).toEqual(
      before.map((_window, ordinal) => [ordinal, 'done', null]),
    );
    expect(sentTo(fx.provider.calls)).toEqual(promptsOf(before.slice(1)));
    // Every turn once: in the window read before the change, or in one read after it.
    const read = [before[0] ?? '', ...fx.provider.calls.map((call) => call.messages[0]?.content)];
    expect(read.flatMap((text) => factsOf(text ?? ''))).toEqual(
      Array.from({ length: TURNS }, (_, k) => k),
    );
  });

  it('whose window 0 still waits under the earlier cut: its further rows are counted and cut the same way', async () => {
    const sourceId = await fx.addSource(SESSION);
    await fx.admin.execute(
      sql`insert into extractions (workspace_id, source_item_id) values (${fx.kenso}, ${sourceId})`,
    );
    await run(fx.deps, (await rowsOf(sourceId))[0]);
    const made = await rowsOf(sourceId);
    expect(made.map((row) => [row.ordinal, row.cut])).toEqual(
      before.map((_window, ordinal) => [ordinal, null]),
    );
    for (const row of made.slice(1)) await run(fx.deps, row);
    expect(sentTo(fx.provider.calls)).toEqual(promptsOf(before));
    expect((await rowsOf(sourceId)).every((row) => row.state === 'done')).toBe(true);
  });

  it('submitted in a batch under the earlier cut: the result is screened against the window the model read', async () => {
    const sourceId = await inFlight();
    const [, row] = await rowsOf(sourceId);
    const extractionId = row?.id as string;
    // A turn that lies whole in the earlier window 1, and a sentence of it today's cut leaves out.
    const k = factsOf(before[1] ?? '')[1] as number;
    expect(before[1]).toContain(note(k));
    expect(today.some((window) => window.includes(note(k)))).toBe(false);

    // What the batch job submits for the row, then the row as the submit leaves it.
    const prepared = await prepareExtraction(fx.deps, extractionId);
    expect(prepared?.request.messages[0]?.content).toBe(
      extractPrompt('session', before[1] ?? '').user,
    );
    await fx.admin.execute(
      sql`update extractions set state = 'submitted' where id = ${extractionId}`,
    );
    await applyExtraction(
      fx.deps,
      extractionId,
      {
        items: [
          {
            text: `The night crew signs for pallets at depot ${k}.`,
            quote: note(k),
            kind: 'fact',
          },
        ],
      },
      {
        endpoint: 'fake',
        model: 'fake-model',
        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
        batch: true,
      },
    );
    expect((await rowsOf(sourceId))[1]).toMatchObject({ state: 'extracted', error_kind: null });
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
      where workspace_id = ${fx.kenso} and action = 'loop.extract'
        and detail->>'extractionId' = ${extractionId}`);
    expect(event?.detail).toMatchObject({ kept: 1, dropped: 0, droppedBy: { quote: 0 } });
  });

  it('queued after the change: every row keeps the cut of 533475f70 and is sent the windows of that commit', async () => {
    const sourceId = await fx.addSource(SESSION);
    expect(await runSource(fx.deps, fx.kenso, sourceId)).toBe(1);
    expect((await rowsOf(sourceId)).map((row) => row.cut)).toEqual([TODAY]);

    await run(fx.deps, (await rowsOf(sourceId))[0]);
    const made = await rowsOf(sourceId);
    expect(made.map((row) => [row.ordinal, row.cut])).toEqual(
      today.map((_window, ordinal) => [ordinal, TODAY]),
    );
    for (const row of made.slice(1)) await run(fx.deps, row);
    expect(sentTo(fx.provider.calls)).toEqual(promptsOf(today));
    expect((await rowsOf(sourceId)).every((row) => row.state === 'done')).toBe(true);
  });

  it('queued before an operator changes LOOP_THRESHOLDS: the rows that still wait read the windows they were counted for', async () => {
    const sourceId = await fx.addSource(SESSION);
    await runSource(fx.deps, fx.kenso, sourceId);
    await run(fx.deps, (await rowsOf(sourceId))[0]);
    expect(cutWindows({ kind: 'session', text: SESSION }, thresholds(changed.env))).not.toEqual(
      today,
    );

    for (const row of (await rowsOf(sourceId)).slice(1)) await run(changed, row);
    expect(sentTo(fx.provider.calls)).toEqual(promptsOf(today));
    expect((await rowsOf(sourceId)).map((row) => [row.state, row.error_kind])).toEqual(
      today.map(() => ['done', null]),
    );
    // A source that arrives under the new setting is cut with it.
    const next = await fx.addSource('user: Depot 7 closes on Friday.\n');
    await runSource(changed, fx.kenso, next);
    expect((await rowsOf(next))[0]?.cut).toEqual({
      ...TODAY,
      windowTokens: 3_000,
      toolOutputMax: 300,
    });
  });

  it('the tick and a run over old sources write the cut on their rows too', async () => {
    const scanned = await fx.addSource('user: Depot 3 closes on Monday.\n');
    await queueExtractions(fx.deps, await fx.state());
    expect((await rowsOf(scanned)).map((row) => row.cut)).toEqual([TODAY]);

    const old = await fx.addSource('user: Depot 4 closes on Tuesday.\n', { ageMinutes: 600 });
    expect(
      await queueOldSources(fx.deps, await fx.state(), new Date(Date.now() - 86_400_000)),
    ).toBe(1);
    expect((await rowsOf(old)).map((row) => row.cut)).toEqual([TODAY]);
  });
});
