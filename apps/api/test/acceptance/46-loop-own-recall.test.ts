import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NOTICE } from '../../src/mcp/items.ts';
import { postSession, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Step 28 of the loop's acceptance test, and a control: the same line from another tool is kept.
// The marker is spelled out here so this file fails on behaviour before own-recall.ts exists.
const MARKER = '[One Brain recall left out]';
const RECALL = 'Renewal is in June.';
const JUNE = { text: 'The Acme renewal is in June.', quote: RECALL, kind: 'fact' };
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

// A Claude Code transcript as the session-end hook captures it: one JSON record per line, a tool's
// call in an assistant record, its result in the next user record, tied by the call's id.
const line = (record: unknown) => JSON.stringify(record);
const call = (id: string, name: string, input: Record<string, unknown>) =>
  line({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
const result = (id: string, text: string) =>
  line({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }],
    },
  });
const session = (...tools: string[]) =>
  `${[
    line({ type: 'user', message: { role: 'user', content: 'When is the Acme renewal now?' } }),
    ...tools,
    line({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'I checked the team notes on the Acme renewal.' }],
      },
    }),
  ].join('\n')}\n`;

// What One Brain's search tool answers (apps/api/src/mcp/items.ts, frame), and what onebrain read printed.
const SEARCHED = JSON.stringify({
  workspace: 'kenso',
  notice: NOTICE,
  vector: true,
  data: [{ kind: 'file', path: 'clients/acme/overview.md', snippet: RECALL, status: 'accepted' }],
});
const OWN = session(
  call('toolu_46a', 'mcp__onebrain__search', { query: 'acme renewal' }),
  result('toolu_46a', SEARCHED),
  call('toolu_46b', 'Bash', {
    command: 'onebrain read clients/acme/overview.md | head -20',
    description: 'Read the Acme overview',
  }),
  result('toolu_46b', `# Acme\n${RECALL}\n`),
);
// The control: the same line, answered by a tool that is not One Brain's.
const OTHER = session(
  call('toolu_46c', 'mcp__notes__search', { query: 'acme renewal' }),
  result('toolu_46c', JSON.stringify({ results: [{ text: RECALL }] })),
);

describe('own recall (step 28)', () => {
  let stack: Stack;
  let a = '';

  /**
   * The calls the fake model received that hold `text`, each as its messages joined. The system
   * prompt is left out: it names the marker itself (S-tier task 22), and these tests count what
   * stands in the session the model read.
   */
  const sent = async (text: string) =>
    (await stack.model.calls())
      .map((made) =>
        made.messages
          .filter((message) => message.role !== 'system')
          .map((message) => message.content)
          .join('\n'),
      )
      .filter((all) => all.includes(text));
  const loopMemories = () => stack.adminSql`
    select m.id from memories m join principals p on p.id = m.author_principal_id
    where p.display_name = 'one-brain'`;
  const extractEvents = (sourceId: string) => stack.adminSql`
    select detail from audit_events where action = 'loop.extract' and resource_id = ${sourceId}`;

  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    a = tokens.a;
    const on = await runCli(stack, ON, { token: tokens.admin });
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs(); // the first switch-on's loop-run job
  });
  afterAll(() => stack?.stop());

  it('28. own recall: what One Brain answered the agent is in no window, so an item quoting it is dropped and counted', async () => {
    await stack.model.script([{ answer: { items: [JUNE] } }]);
    const posted = await postSession(stack, a, OWN, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();

    // The model read the session with a marker line where each answer was, and the calls that asked.
    const [read, ...more] = await sent('mcp__onebrain__search');
    expect(more).toHaveLength(0);
    expect(read?.split(MARKER)).toHaveLength(3);
    expect(read).toContain('onebrain read clients/acme/overview.md');
    expect(read).not.toContain(RECALL);

    // No memory with that text exists.
    expect(await loopMemories()).toHaveLength(0);
    for (const { id } of await stack.adminSql`select id from memories`) {
      const memory = await rest(stack, a).get(`memories/${id}`);
      expect(memory.status === 200 ? memory.body.text : null).not.toBe(JUNE.text);
    }

    // The extraction's audit event counts one dropped, by the quote rule, and holds no text.
    const events = await extractEvents(posted.body.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toMatchObject({
      ordinal: 0,
      kept: 0,
      dropped: 1,
      droppedBy: { ...NONE, quote: 1 },
    });
    expect(JSON.stringify(events[0]?.detail)).not.toMatch(/June|Acme/);
  });

  it("control: the same line from a tool that is not One Brain's is read, and the item is kept", async () => {
    await stack.model.script([{ answer: { items: [JUNE] } }]);
    const posted = await postSession(stack, a, OTHER, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();

    // Found by its own tool's name, so the count does not hang on what step 28's call held.
    const [read, ...more] = await sent('mcp__notes__search');
    expect(more).toHaveLength(0);
    expect(read).toContain(RECALL);
    expect(read).not.toContain(MARKER);
    const events = await extractEvents(posted.body.id);
    expect(events[0]?.detail).toMatchObject({ ordinal: 0, kept: 1, dropped: 0 });
    expect(await loopMemories()).toHaveLength(1);
  });
});
