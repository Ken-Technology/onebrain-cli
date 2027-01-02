// DEV-33602: what agents wrote to each other in GET export: the talks, the messages and the summaries of
// jobs that the person may read on the message board, and no more. The rest of an export is in
// packages/domain/test/lifecycle-export.test.ts, and what every field is called in docs/export-format.md.
import type { Caller } from '@onebrain/db';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { exportWorkspace } from '../../src/lifecycle/index.ts';
import {
  boardParts,
  getTalk,
  listTalks,
  putSession,
  type SessionInput,
  sendMessage,
} from '../../src/messages/index.ts';
import { addRule } from '../access-rules/helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

type Line = Record<string, unknown> & { id: string };
type Held = { talks: Line[]; messages: Line[]; jobs: Line[]; counts: Record<string, number> };

let fx: LoopFixture;
let alice: Caller; // Alice's agent
let bob: Caller; // Bob's

let sessions = 0;
const session = async (by: Caller, input: Partial<SessionInput> = {}) => {
  const client = `session-${++sessions}`;
  const { address } = await putSession(fx.ctx, by, {
    harness: 'claude-code',
    session: client,
    state: 'working',
    ...input,
  });
  const [row] = await fx.sql`select id from agent_sessions where address = ${address}`;
  return { by, address, client, id: row?.id as string };
};
type Agent = Awaited<ReturnType<typeof session>>;
const send = async (from: Agent, to: Agent, text: string) => {
  const [sent] = await sendMessage(fx.ctx, from.by, { from: from.address, to: to.address, text });
  return sent?.id as string;
};
const exported = async (person: Caller): Promise<Held> => {
  const { stream } = await exportWorkspace(fx.ctx, person);
  const entries = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
  const text = (name: string) => strFromU8(entries[name] ?? new Uint8Array());
  const lines = (name: string): Line[] =>
    text(name)
      .split('\n')
      .flatMap((line) => (line ? [JSON.parse(line)] : []));
  return {
    talks: lines('agent-talks.jsonl'),
    messages: lines('agent-messages.jsonl'),
    jobs: lines('agent-jobs.jsonl'),
    counts: JSON.parse(text('manifest.json')).counts,
  };
};
const ids = (lines: { id: string }[]) => lines.map(({ id }) => id).sort();
const texts = ({ messages }: Held) => messages.map(({ text }) => text).sort();
/** What the board shows this person: every talk, and every message in them. */
const onBoard = async (person: Caller) => {
  const { data } = await listTalks(fx.ctx, person, { list: 'all', limit: 100 });
  const pages = await Promise.all(data.map(({ id }) => getTalk(fx.ctx, person, { talk: id })));
  return { talks: ids(data), messages: ids(pages.flatMap(({ messages }) => messages)) };
};

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  await fx.sql`update workspaces set agent_messages = true where id = ${fx.kenso}`;
  const agent = async (of: Caller): Promise<Caller> => {
    const [row] = await fx.sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${`${of.displayName}-laptop`}, ${fx.kenso}, 'user', ${of.principalId}) returning id`;
    const owner = of.principalId;
    return { ...of, kind: 'agent', principalId: row?.id, ownerPrincipalId: owner, actsAs: owner };
  };
  alice = await agent(fx.asA);
  bob = await agent(fx.asB);
}, 120_000);
afterAll(() => fx?.close());

it('has the talks, messages and job summaries a person may read on the board, and no more', async () => {
  const [mine, his] = [await session(alice), await session(bob)];
  const helper = await session(alice, { session: mine.client, agent: 'tests' });
  const shut = await session(alice, { private: true });
  const open = await send(mine, his, 'Which rate do I use?');
  const old = await send(his, mine, 'The one of March.');
  const secret = await send(shut, mine, 'My salary is in the sheet');
  const note = await send(helper, mine, 'All tests pass');
  // After 30 days the text is gone, and the message stays.
  await fx.sql`update agent_messages set text_enc = null where id = ${old}`;
  const seal = (column: string, text: string) =>
    fx.admin.transaction((tx) =>
      encryptField(tx, fx.ctx, fx.kenso, `agent_jobs.${column}`, mine.id, text),
    );
  await fx.sql`
    update agent_jobs set summary_open = true, summarized_at = now(),
           title_enc = ${await seal('title_enc', 'Invoice totals')},
           summary_enc = ${await seal('summary_enc', boardParts.seal([{ text: 'Rounds once, ' }, { text: 'at the end.', job: his.id }]))}
     where id = ${mine.id}`;
  const [{ talk_id: talk } = {}] =
    await fx.sql`select talk_id from agent_messages where id = ${open}`;

  const [a, b] = [await exported(fx.asA), await exported(fx.asB)];

  expect(texts(a)).toEqual(
    ['Which rate do I use?', null, 'My salary is in the sheet', 'All tests pass'].sort(),
  );
  expect(ids(a.messages)).toEqual([open, old, secret, note].sort());
  // Bob reads what is everybody's, and nothing of what Alice's private session wrote.
  expect(ids(b.messages)).toEqual([open, old, note].sort());
  for (const [person, held] of [
    [fx.asA, a],
    [fx.asB, b],
  ] as const) {
    const board = await onBoard(person);
    expect(ids(held.talks)).toEqual(board.talks);
    expect(ids(held.messages)).toEqual([...board.messages, note].sort());
    expect(held.counts).toMatchObject({
      agentTalks: held.talks.length,
      agentMessages: held.messages.length,
      agentJobs: held.jobs.length,
    });
  }
  const iso = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:]{8}\.\d{3}Z$/);
  expect(b.messages.find(({ id }) => id === open)).toEqual({
    id: open,
    talk,
    job: null,
    kind: 'note',
    from: mine.address,
    to: his.address,
    person: null,
    text: 'Which rate do I use?',
    createdAt: iso,
  });
  expect(b.messages.find(({ id }) => id === note)).toMatchObject({ talk: null, job: mine.id });
  expect(b.talks).toEqual([
    {
      id: talk,
      title: 'Which rate do I use?',
      detail: null,
      state: 'open',
      question: null,
      jobs: [mine.id, his.id],
      messages: 2,
      firstAt: iso,
      lastAt: iso,
    },
  ]);
  expect(b.jobs.find(({ id }) => id === mine.id)).toEqual({
    id: mine.id,
    label: mine.address,
    title: 'Invoice totals',
    person: 'a@test',
    state: 'running',
    now: null,
    summary: 'Rounds once, at the end.',
    startedAt: iso,
    endedAt: null,
    lastAt: iso,
  });
  expect(ids(b.jobs)).not.toContain(shut.id);
  const events = await fx.sql`
    select detail from audit_events where action = 'workspace.export' order by seq desc limit 1`;
  expect(events[0]?.detail).toMatchObject({ agentTalks: 1, agentJobs: b.jobs.length });

  // Where they were switched off again, what is still kept is a person's to take out.
  await fx.sql`update workspaces set agent_messages = false where id = ${fx.kenso}`;
  expect(ids((await exported(fx.asA)).messages)).toEqual(ids(a.messages));
  await fx.sql`update workspaces set agent_messages = true where id = ${fx.kenso}`;
});

it('goes by the access rules as the board does', async () => {
  const [mine, his] = [await session(alice), await session(bob)];
  await send(mine, his, 'Dana starts at 95,000 EUR');
  const before = await exported(fx.asAdmin);
  expect(texts(before)).toContain('Dana starts at 95,000 EUR');
  // A rule that nobody asked the messages about yet: only the two people in the talk read it.
  const rule = await addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence: 'Pay', principalIds: [] },
  );
  try {
    for (const person of [fx.asA, fx.asB, fx.asAdmin]) {
      const [held, board] = [await exported(person), await onBoard(person)];
      expect(ids(held.talks)).toEqual(board.talks);
      expect(ids(held.messages.filter(({ talk }) => talk))).toEqual(board.messages);
      expect(texts(held).includes('Dana starts at 95,000 EUR')).toBe(person !== fx.asAdmin);
    }
  } finally {
    await fx.sql`delete from access_rules where id = ${rule}`;
  }
});

it('takes more than one page of them', async () => {
  const [mine, his] = [await session(alice), await session(bob)];
  await fx.sql`
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                job_id, audience_id)
    select ${fx.kenso}, 'note', 'delivered', ${mine.id}, ${fx.a}, ${his.id}, ${fx.b}, ${mine.id}, ${fx.kenso}
      from generate_series(1, 2100)`;
  const { messages, counts } = await exported(fx.asB);
  expect(messages.filter(({ job }) => job === mine.id)).toHaveLength(2_100);
  expect([new Set(ids(messages)).size, counts.agentMessages]).toEqual([
    messages.length,
    messages.length,
  ]);
});
