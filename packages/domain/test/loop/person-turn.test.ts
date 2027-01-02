// S-tier task 135 (F8): what the person typed in a captured session starts at the recall floor, so
// it reaches the brief and per-turn recall the day it is saved. What the assistant said there stays
// at 0.55, and a quote recorded before this task reads as it did.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { getBrief } from '../../src/brief/brief.ts';
import { clearBriefCache } from '../../src/brief/cache.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

const TYPED = 'our Acme contact prefers calls on Tuesday mornings';
const SAID = 'the Acme invoice is due on the fifth of each month';

// Task 159: a prompt a program or another agent wrote is not a line the person typed. Sessions in
// the shapes Claude Code and Codex write (fields and values from real records, made-up text).
const CLAUDE_CODE_META = {
  isSidechain: false,
  userType: 'external',
  entrypoint: 'cli',
  cwd: '/work/acme',
  sessionId: 'sess-1',
  version: '2.1.332',
};
const claudeCode = (said: string, extra: Record<string, unknown>, answer = 'Noted.') =>
  [
    { type: 'user', message: { role: 'user', content: said }, ...extra },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-test-1',
        content: [{ type: 'text', text: answer }],
      },
    },
  ]
    .map((record) => `${JSON.stringify({ ...CLAUDE_CODE_META, ...record })}\n`)
    .join('');
const codex = (said: string, meta: Record<string, unknown>) =>
  [
    {
      type: 'session_meta',
      payload: { id: 'c-1', session_id: 'c-1', cwd: '/work/acme', cli_version: '0.172.0', ...meta },
    },
    { type: 'event_msg', payload: { type: 'user_message', message: said, images: [] } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Noted.' }],
      },
    },
  ]
    .map((record) => `${JSON.stringify({ timestamp: '2026-11-16T09:00:00.000Z', ...record })}\n`)
    .join('');

let fx: LoopFixture;
let typedId = '';
let saidId = '';
beforeAll(async () => {
  fx = await loopFixture();
  // Typed in Claude Code's terminal UI: a plain transcript's `user:` line is no one's (F3).
  const sourceId = await fx.addSource(
    claudeCode(`Please remember that ${TYPED}.`, {}, `Noted. Also, ${SAID}.`),
  );
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    {
      answer: {
        items: [
          {
            text: 'The Acme contact prefers calls on Tuesday mornings.',
            quote: TYPED,
            kind: 'fact',
          },
          { text: 'The Acme invoice is due on the 5th of each month.', quote: SAID, kind: 'fact' },
        ],
      },
    },
  ]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  const rows = await fx.sql<{ memory_id: string; person_turn: boolean; tier: number }[]>`
    select e.memory_id, e.person_turn, m.source_tier as tier
      from memory_evidence e join memories m on m.id = e.memory_id
     where e.source_item_id = ${sourceId}`;
  expect(rows.map((row) => [row.person_turn, row.tier]).sort()).toEqual([
    [false, 3],
    [true, 3],
  ]);
  typedId = rows.find((row) => row.person_turn)?.memory_id ?? '';
  saidId = rows.find((row) => !row.person_turn)?.memory_id ?? '';
});
afterAll(() => fx?.close());
beforeEach(() => clearBriefCache());

const confidence = (id: string) =>
  withLoop(fx.deps.db, fx.kenso, async (tx) => {
    const factors = (await loadFactors(tx, [{ kind: 'memory', id }])).get(`memory:${id}`);
    return factors ? confidenceOf(factors, new Date()).value : null;
  });
const briefIds = async () =>
  (await getBrief(fx.ctx, fx.asAdmin, { scope: ['clients/acme'] })).items.map((item) => item.id);

it('starts what the person typed at 0.6 and what the assistant said at 0.55', async () => {
  expect(await confidence(typedId)).toBe(0.6);
  expect(await confidence(saidId)).toBe(0.55);
});

it('puts what the person typed in the brief on the day it is saved, and not what the assistant said', async () => {
  const brief = await getBrief(fx.ctx, fx.asAdmin, { scope: ['clients/acme'] });
  expect(brief.items).toContainEqual({ kind: 'memory', id: typedId, confidence: 0.6 });
  expect(brief.items.map((item) => item.id)).not.toContain(saidId);
});

it.each([
  ['an interactive Claude Code session', 'Monday', 0.6, (said: string) => claudeCode(said, {})],
  [
    'a claude -p run',
    'Tuesday',
    0.55,
    (said: string) => claudeCode(said, { entrypoint: 'sdk-cli' }),
  ],
  [
    "a subagent's side conversation",
    'Wednesday',
    0.55,
    (said: string) => claudeCode(said, { isSidechain: true, agentId: 'agent-7' }),
  ],
  [
    'a codex exec run',
    'Thursday',
    0.55,
    (said: string) => codex(said, { originator: 'codex_exec', source: 'exec' }),
  ],
  [
    'an interactive Codex session',
    'Friday',
    0.6,
    (said: string) => codex(said, { originator: 'codex_cli_rs', source: 'cli' }),
  ],
  // S-tier F3: the SDK writes every turn it captures as `user:`, a support bot's customer's too.
  ['a plain transcript', 'Saturday', 0.55, (said: string) => `user: ${said}\nassistant: Noted.\n`],
])(
  'starts the line that asks to remember a fact in %s at the right confidence',
  async (_name, day, expected, session) => {
    const fact = `our Acme contact prefers calls on ${day} afternoons`;
    const sourceId = await fx.addSource(session(`Please remember that ${fact}.`));
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    fx.provider.script([
      {
        answer: {
          items: [
            {
              text: `The Acme contact prefers calls on ${day} afternoons.`,
              quote: fact,
              kind: 'fact',
            },
          ],
        },
      },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    const { memory_id, tier } = await fx.one<{ memory_id: string; tier: number }>(sql`
      select e.memory_id, m.source_tier as tier
        from memory_evidence e join memories m on m.id = e.memory_id
       where e.source_item_id = ${sourceId}`);
    expect(tier).toBe(3);
    expect(await confidence(memory_id)).toBe(expected);
  },
);

it('reads a quote recorded before task 135 as before: 0.55, out of the brief', async () => {
  await fx.sql`update memory_evidence set person_turn = default where memory_id = ${typedId}`;
  expect(await confidence(typedId)).toBe(0.55);
  expect(await briefIds()).not.toContain(typedId);
});
