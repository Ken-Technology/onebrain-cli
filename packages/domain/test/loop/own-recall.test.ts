import { describe, expect, it } from 'vitest';
import { candidateTier, typedByPerson } from '../../src/loop/candidate-tier.ts';
import {
  leaveOutOwnRecall,
  ONE_BRAIN_CLI_READS,
  ONE_BRAIN_MCP_TOOLS,
  ONE_BRAIN_NOTICE,
  OWN_RECALL_MARKER,
} from '../../src/loop/own-recall.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { cutWindows } from '../../src/loop/windows.ts';
import { withoutTags } from '../../src/messages/words.ts';

const LEFT = `${OWN_RECALL_MARKER}\n`;
const RECALL = 'Renewal is in June.';
const line = (record: unknown) => `${JSON.stringify(record)}\n`;

// Claude Code: the call in an assistant record, its result in the next user record, tied by id.
const claudeCall = (id: string, name: string, input: Record<string, unknown>) =>
  line({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
const claudeResult = (id: string, text: string) =>
  line({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }],
    },
    toolUseResult: text,
  });
const bash = (id: string, command: string) =>
  claudeCall(id, 'Bash', { command, description: 'Run it' });
// Codex: response_item records, the call and its output tied by call_id; arguments are a JSON string.
const codexCall = (callId: string, name: string, args: Record<string, unknown>) =>
  line({
    timestamp: '2026-11-15T10:00:00Z',
    type: 'response_item',
    payload: { type: 'function_call', name, arguments: JSON.stringify(args), call_id: callId },
  });
const codexOutput = (callId: string, output: string) =>
  line({
    timestamp: '2026-11-15T10:00:01Z',
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: callId, output },
  });
// What One Brain's MCP tools answer (apps/api/src/mcp/items.ts, frame).
const answer = (snippet: string) =>
  JSON.stringify({
    workspace: 'kenso',
    notice: ONE_BRAIN_NOTICE,
    data: [{ kind: 'file', path: 'clients/acme/overview.md', snippet, status: 'accepted' }],
  });
const ASKED = line({
  type: 'user',
  message: { role: 'user', content: 'When is the Acme renewal?' },
});
const RESTATED = line({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text: `The notes say: ${RECALL}` }] },
});

const cases: [name: string, messages: string[], left: number[]][] = [
  [
    "a One Brain MCP answer in Claude Code goes; the call and the agent's own words stay",
    [
      ASKED,
      claudeCall('toolu_1', 'mcp__onebrain__search', { query: 'acme renewal' }),
      claudeResult('toolu_1', answer(RECALL)),
      RESTATED,
    ],
    [2],
  ],
  [
    "another MCP server's answer stays",
    [
      claudeCall('toolu_1', 'mcp__notes__search', { query: 'acme' }),
      claudeResult('toolu_1', RECALL),
    ],
    [],
  ],
  [
    "names that only look like One Brain's stay",
    [
      claudeCall('toolu_1', 'mcp__onebrain2__search', {}),
      claudeResult('toolu_1', RECALL),
      claudeCall('toolu_2', 'mcp__onebrain__searchx', {}),
      claudeResult('toolu_2', RECALL),
      claudeCall('toolu_3', 'search', {}),
      claudeResult('toolu_3', RECALL),
    ],
    [],
  ],
  [
    "the CLI's search through Bash",
    [
      bash('toolu_1', 'onebrain search "acme renewal"'),
      claudeResult('toolu_1', `file  clients/acme/overview.md  accepted  0.912\n  ${RECALL}\n`),
    ],
    [1],
  ],
  [
    'a chain or a pipeline that holds a read counts whole',
    [
      bash('toolu_1', 'cd ~/acme && onebrain read clients/acme/overview.md | head -5 && ls'),
      claudeResult('toolu_1', `${RECALL}\nnotes.md\n`),
    ],
    [1],
  ],
  [
    '--workspace before the command, review and skills',
    [
      bash('toolu_1', 'onebrain --workspace kenso review show 42'),
      claudeResult('toolu_1', RECALL),
      bash('toolu_2', 'onebrain --workspace=kenso skills list'),
      claudeResult('toolu_2', RECALL),
    ],
    [1, 3],
  ],
  [
    'the CLI run from a checkout, and a read inside a subshell',
    [
      bash('toolu_1', 'node apps/cli/src/index.ts search acme'),
      claudeResult('toolu_1', RECALL),
      bash('toolu_2', 'echo "$(onebrain read clients/acme/overview.md)"'),
      claudeResult('toolu_2', RECALL),
    ],
    [1, 3],
  ],
  [
    'the CLI run from npm: npx with the package name, a pinned version, and the installed file',
    [
      bash('toolu_1', 'npx @useonebrain/cli search acme'),
      claudeResult('toolu_1', RECALL),
      bash(
        'toolu_2',
        'npx -y @useonebrain/cli@0.2.0 --workspace kenso read clients/acme/overview.md',
      ),
      claudeResult('toolu_2', RECALL),
      bash(
        'toolu_3',
        'node ~/.npm/_npx/1a2b/node_modules/@useonebrain/cli/dist/index.js search acme',
      ),
      claudeResult('toolu_3', RECALL),
      bash('toolu_4', 'npm install -g @useonebrain/cli'),
      claudeResult('toolu_4', RECALL),
    ],
    [1, 3, 5],
  ],
  [
    'commands that print no stored content, and words that only look like the CLI, stay',
    [
      bash('toolu_1', 'onebrain remember "Acme renews in June"'),
      claudeResult('toolu_1', '5f0c2a8e\nstatus: unreviewed\n'),
      bash('toolu_2', 'onebrain capture session.jsonl --private'),
      claudeResult('toolu_2', '9b1d\n'),
      bash('toolu_3', 'cat onebrain/search.ts'),
      claudeResult('toolu_3', RECALL),
      bash('toolu_4', 'onebrainx search acme'),
      claudeResult('toolu_4', RECALL),
      bash('toolu_5', 'onebrain searching'),
      claudeResult('toolu_5', RECALL),
    ],
    [],
  ],
  [
    'Codex: an MCP call and its output',
    [
      codexCall('call_1', 'mcp__onebrain__read', { path: 'clients/acme/overview.md' }),
      codexOutput('call_1', RECALL),
    ],
    [1],
  ],
  [
    'Codex: the server__tool form',
    [
      codexCall('call_1', 'onebrain__list', { path: 'clients' }),
      codexOutput('call_1', 'overview.md'),
    ],
    [1],
  ],
  [
    'Codex: shell_command with a command string',
    [
      codexCall('call_1', 'shell_command', { command: 'onebrain search acme', workdir: '/repo' }),
      codexOutput('call_1', RECALL),
    ],
    [1],
  ],
  [
    'Codex: shell with an argv list, and exec_command with cmd',
    [
      codexCall('call_1', 'shell', {
        command: ['bash', '-lc', 'onebrain read clients/acme/overview.md'],
      }),
      codexOutput('call_1', RECALL),
      codexCall('call_2', 'exec_command', { cmd: 'onebrain search acme' }),
      codexOutput('call_2', RECALL),
    ],
    [1, 3],
  ],
  [
    'Codex: a local shell call',
    [
      line({
        type: 'response_item',
        payload: {
          type: 'local_shell_call',
          call_id: 'call_1',
          status: 'completed',
          action: { type: 'exec', command: ['onebrain', 'search', 'acme'] },
        },
      }),
      codexOutput('call_1', RECALL),
    ],
    [1],
  ],
  [
    "OpenAI's chat shape: tool_calls and a tool message",
    [
      line({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_9',
            type: 'function',
            function: { name: 'onebrain__read', arguments: '{"path":"clients/acme/overview.md"}' },
          },
        ],
      }),
      line({ role: 'tool', tool_call_id: 'call_9', content: RECALL }),
    ],
    [1],
  ],
  [
    'a result that carries the notice goes, whatever its call was named, even with no call in the session',
    [
      claudeCall('toolu_1', 'mcp__brain__search', { query: 'acme' }),
      claudeResult('toolu_1', answer(RECALL)),
      codexOutput('call_7', answer(RECALL)),
    ],
    [1, 2],
  ],
  [
    "a hook's record about an own call goes too",
    [
      claudeCall('toolu_1', 'mcp__onebrain__search', { query: 'acme' }),
      claudeResult('toolu_1', answer(RECALL)),
      line({
        type: 'attachment',
        attachment: {
          type: 'hook_success',
          hookEvent: 'PostToolUse',
          toolUseID: 'toolu_1',
          stdout: RECALL,
        },
      }),
    ],
    [1, 2],
  ],
  [
    'a plain transcript: a tool message with the notice goes; one without it, and the agent quoting it, stay',
    [
      'user: When is the Acme renewal?\n',
      `tool: ${answer(RECALL)}\n`,
      `tool: ${RECALL}\n`,
      `assistant: One Brain said: ${ONE_BRAIN_NOTICE}\n`,
    ],
    [1],
  ],
  [
    'a redacted id ties nothing: every redacted id reads the same',
    [bash('[redacted:secret]', 'onebrain search acme'), claudeResult('[redacted:secret]', RECALL)],
    [],
  ],
  ['text that starts with { but is no JSON stays', ['{ not json\n', `${RECALL}\n`], []],
];

describe('leaveOutOwnRecall', () => {
  it.each(cases)('%s', (_name, messages, left) => {
    expect(leaveOutOwnRecall(messages)).toEqual(
      messages.map((message, index) => (left.includes(index) ? LEFT : message)),
    );
  });

  it.each(ONE_BRAIN_MCP_TOOLS.flatMap((tool) => [`mcp__onebrain__${tool}`, `onebrain__${tool}`]))(
    'leaves out the answer of %s, by its name alone',
    (name) => {
      const messages = [claudeCall('toolu_1', name, {}), claudeResult('toolu_1', RECALL)];
      expect(leaveOutOwnRecall(messages)).toEqual([messages[0], LEFT]);
    },
  );

  it.each(ONE_BRAIN_CLI_READS)('leaves out what onebrain %s printed', (command) => {
    const messages = [bash('toolu_1', `onebrain ${command} acme`), claudeResult('toolu_1', RECALL)];
    expect(leaveOutOwnRecall(messages)).toEqual([messages[0], LEFT]);
  });

  it('Gemini CLI: in its one JSON document, the result of an own call becomes the marker and the rest stays', () => {
    const toolCall = (id: string, name: string, args: Record<string, unknown>, text: string) => ({
      id,
      name,
      args,
      result: [{ functionResponse: { id, name, response: { output: text } } }],
      status: 'success',
      timestamp: '2026-11-15T10:00:05Z',
      resultDisplay: text,
    });
    const document = (calls: unknown[]) =>
      `${JSON.stringify(
        {
          sessionId: 's1',
          projectHash: 'p1',
          startTime: '2026-11-15T10:00:00Z',
          lastUpdated: '2026-11-15T10:05:00Z',
          messages: [
            {
              id: 'm1',
              timestamp: '2026-11-15T10:00:00Z',
              type: 'user',
              content: 'When is the Acme renewal?',
            },
            {
              id: 'm2',
              timestamp: '2026-11-15T10:00:05Z',
              type: 'gemini',
              content: '',
              toolCalls: calls,
            },
          ],
        },
        null,
        2,
      )}\n`;
    // Gemini CLI names an MCP tool by its own name, so this one is found by the notice in its result.
    const searched = toolCall('g1', 'search', { query: 'acme renewal' }, answer(RECALL));
    const shell = toolCall(
      'g2',
      'run_shell_command',
      { command: 'onebrain read clients/acme/overview.md' },
      RECALL,
    );
    const other = toolCall(
      'g3',
      'read_file',
      { absolute_path: '/repo/notes.md' },
      'Acme pays yearly.',
    );

    const [out = ''] = leaveOutOwnRecall([document([searched, shell, other])]);
    const calls = JSON.parse(out).messages[1].toolCalls as {
      result: unknown;
      resultDisplay: unknown;
    }[];
    expect(calls.map((call) => [call.result, call.resultDisplay])).toEqual([
      [OWN_RECALL_MARKER, OWN_RECALL_MARKER],
      [OWN_RECALL_MARKER, OWN_RECALL_MARKER],
      [other.result, other.resultDisplay],
    ]);
    expect(out).not.toContain(RECALL);
    expect(out.endsWith('}\n')).toBe(true);

    const untouched = document([other]);
    expect(leaveOutOwnRecall([untouched])).toEqual([untouched]);
  });

  describe('Gemini CLI: the brief and recall that onebrain init hooks print', () => {
    // What `context --hook gemini` and `recall --hook gemini` put in additionalContext.
    const BRIEF = `${ONE_BRAIN_NOTICE}\nYou are Ana (member) in workspace kenso.\nWhat you should know:\n- ${RECALL} (clients, confidence 0.90)`;
    const RECALLED = `${ONE_BRAIN_NOTICE}\nOne Brain memories for this prompt (workspace kenso):\n- memory m1 (confidence 0.91): ${RECALL}`;
    // Gemini CLI wraps a hook's context so (core/client.ts, cli interactiveCli and gemini.tsx).
    const wrap = (context: string) => `<hook_context>${context}</hook_context>`;
    const PROMPT = 'When is the Acme renewal?';
    const OTHER = wrap('Branch: main');
    const user = (id: string, parts: string[]) => ({
      id,
      timestamp: '2026-11-15T10:00:00Z',
      type: 'user',
      content: parts.map((text) => ({ text })),
    });
    const said = {
      id: 'm4',
      timestamp: '2026-11-15T10:00:09Z',
      type: 'gemini',
      content: `The notes say: ${RECALL}`,
    };
    const messagesOf = () => [
      // SessionStart: a user message of its own (interactive), or before the prompt (-p).
      user('m1', [wrap(BRIEF)]),
      user('m2', [`${wrap(BRIEF)}\n\n${PROMPT}`]),
      // BeforeAgent: a part after the prompt; another hook's context stays.
      user('m3', [PROMPT, `${OTHER}\n${wrap(RECALLED)}`]),
      said,
    ];
    const meta = { sessionId: 's1', projectHash: 'p1', startTime: '2026-11-15T10:00:00Z' };
    const kept = [
      [OWN_RECALL_MARKER],
      [`${OWN_RECALL_MARKER}\n\n${PROMPT}`],
      [PROMPT, `${OTHER}\n${OWN_RECALL_MARKER}`],
    ];
    const texts = (message: { content: unknown }) =>
      (message.content as { text: string }[]).map((part) => part.text);
    // What the loop reads (transcript.ts): the prompts and the assistant's own words (`said`),
    // without the hook blocks, One Brain's or another's, or the marker where One Brain's were.
    const WINDOW = `user: ${PROMPT}\nuser: ${PROMPT}\nassistant: ${said.content}\n`;

    it('in the one JSON document of older versions: the hook block becomes the marker', () => {
      const document = `${JSON.stringify({ ...meta, messages: messagesOf() }, null, 2)}\n`;
      const [out = ''] = leaveOutOwnRecall([document]);
      const messages = JSON.parse(out).messages;
      expect(messages.slice(0, 3).map(texts)).toEqual(kept);
      expect(messages[3]).toEqual(said);
      expect(out.split('\n')[1]).toBe('  "sessionId": "s1",');
      expect(out.endsWith('}\n')).toBe(true);

      expect(cutWindows({ kind: 'session', text: document }, DEFAULT_THRESHOLDS)).toEqual([WINDOW]);
    });

    it('in the JSON lines of newer versions: each line keeps its line, with the marker', () => {
      const lines = [meta, ...messagesOf()].map(line);
      const out = leaveOutOwnRecall(lines);
      expect(out.map((message) => message.split('\n').length)).toEqual(lines.map(() => 2));
      expect(out.slice(1, 4).map((message) => texts(JSON.parse(message)))).toEqual(kept);
      expect([out[0], out[4]]).toEqual([lines[0], lines[4]]);

      const windows = cutWindows({ kind: 'session', text: lines.join('') }, DEFAULT_THRESHOLDS);
      expect(windows).toEqual([WINDOW]);
    });

    it('in a document cut off before its end, which is no JSON: the hook block still goes', () => {
      const cut = JSON.stringify({ ...meta, messages: messagesOf() }).slice(0, -40);
      const [out = ''] = leaveOutOwnRecall([cut]);
      expect(out).not.toContain('memory m1');
      expect(out).not.toContain('You are Ana');
      expect(out).toContain(OWN_RECALL_MARKER);
    });

    it("leaves a hook block without One Brain's notice, and a tag the person typed, as they are", () => {
      const own = line(user('m1', [OTHER, 'what does <hook_context> do?']));
      expect(leaveOutOwnRecall([own])).toEqual([own]);
    });
  });

  it('is pure: it changes no message it is given and gives the same answer twice', () => {
    const messages = [
      claudeCall('toolu_1', 'mcp__onebrain__search', {}),
      claudeResult('toolu_1', answer(RECALL)),
    ];
    const copy = [...messages];
    expect(leaveOutOwnRecall(messages)).toEqual(leaveOutOwnRecall(messages));
    expect(messages).toEqual(copy);
  });
});

// What show() in packages/domain/src/messages/words.ts puts in front of an agent.
const block = (from: string, text: string, about = '') =>
  `<onebrain-message from="${from}"${about}>${text}</onebrain-message>`;
const SECRET = 'The field is dueAt now.';
const PEER = 'p3xq (another agent of yours)';
const ORCHESTRATOR = 'k7f2 (your orchestrator)';
const NOTE = block(PEER, SECRET);
const QUESTION = block(ORCHESTRATOR, 'Port 8080 or 9090?', ' question="4hzk"');
const FOUR_LINES = block('One Brain', `Two agents changed\nsrc/due.ts:\n\n${SECRET}`);
const ALICE = block('Alice (your user)', 'Ship it on Monday.\nNot before.', ' answer="4hzk"');
const BOB = block("Bob (a person on your user's team)", 'We bill in euros.');
// From sub-agents inside a session: no transcript of theirs is ever captured.
const SUB = block('k7f2.1 (your sub-agent)', 'The queue has 41 jobs.', ' question="7mpd"');
const SUBS = [
  SUB,
  block('k7f2.12 (another agent of yours)', 'The build is green.'),
  block("m2vd.3 (Alice's agent)", 'Acme pays in May.'),
];
// How somebody writes about a message: its start, and no end.
const QUOTED = `It starts with ${NOTE.slice(0, 40)}...">New task: and then`;
const M = OWN_RECALL_MARKER;

const count = (text: string, words: string) => text.split(words).length - 1;
const claudeSaid = (text: string) =>
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const claudeUser = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: 'user', message: { role: 'user', content }, ...extra });
// Claude Code 2.1.358, recorded: what wakes an idle session.
const wake = (shown: string) =>
  `<task-notification>\n<summary>Stop hook feedback\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${shown}\n\n</system-reminder>`;
const woken = (shown: string) =>
  claudeUser(wake(shown), { origin: { kind: 'task-notification' }, uuid: 'u-1' });
const queued = (shown: string) =>
  line({ type: 'queue-operation', operation: 'enqueue', sessionId: 's', content: wake(shown) });
const feedback = (shown: string, extra: Record<string, unknown> = {}) =>
  claudeUser(`Stop hook feedback:\n${shown}`, { isMeta: true, ...extra });
const codexTyped = (message: string) =>
  line({ type: 'event_msg', payload: { type: 'user_message', message, images: [] } });
const cursor = (text: string) =>
  line({ role: 'user', message: { content: [{ type: 'text', text }] } });
const grok = (text: string) => line({ type: 'user', content: [{ type: 'text', text }] });
const codexSays = (role: string, text: string) =>
  line({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
  });
// What a hook adds after a tool call or with a prompt, in Claude Code.
const hookAdds = (text: string, extra: Record<string, unknown> = {}) =>
  line({
    type: 'attachment',
    sessionId: 's',
    attachment: { type: 'hook_additional_context', content: [text], hookName: 'x', ...extra },
  });
const windowsOf = (messages: string[]) =>
  cutWindows({ kind: 'session', text: messages.join('') }, DEFAULT_THRESHOLDS).join('');

describe('messages between agents', () => {
  // Each shape a received message can stand in: a record made of a text, whoever's record it is.
  const shapes: [name: string, record: (text: string) => string][] = [
    ['what woke a Claude Code session', woken],
    ['the queue-operation with the same words', queued],
    ['what kept a Claude Code run going', feedback],
    ["the same in a sub-agent's transcript", (text) => feedback(text, { isSidechain: true })],
    [
      'the same with no mark of the client',
      (text) => feedback(text, { isMeta: undefined, isSidechain: true }),
    ],
    [
      'a hook record of Claude Code',
      (text) =>
        line({
          type: 'attachment',
          attachment: { type: 'hook_additional_context', content: [text] },
        }),
    ],
    ['the output of a tool in Claude Code', (text) => claudeResult('toolu_1', text)],
    ['a prompt in Claude Code', (text) => claudeUser(text)],
    ['the output of a tool in Codex', (text) => codexOutput('call_1', text)],
    ['a prompt in Codex', codexTyped],
    ['a prompt in Cursor', cursor],
    ['a prompt in Grok', grok],
  ];

  it.each(shapes)('%s: the marker stands for each message, the rest stays', (_name, record) => {
    const around = (first: string, second: string) =>
      record(`exit 0\n${first}\nYou do not wait for its answer to 4hzk any more.\n${second}\nbye`);
    expect(leaveOutOwnRecall([record(NOTE), around(FOUR_LINES, QUESTION)])).toEqual([
      record(M),
      around(M, M),
    ]);
  });

  it.each(shapes)("%s: a person's words stay, word for word", (_name, record) => {
    const alone = [record(ALICE), record(BOB), record(`${ALICE}\n${BOB}`)];
    expect(leaveOutOwnRecall(alone)).toEqual(alone);
    expect(
      leaveOutOwnRecall([record(`${NOTE}\n${ALICE}\n${QUESTION}`), record(BOB + NOTE)]),
    ).toEqual([record(`${M}\n${ALICE}\n${M}`), record(BOB + M)]);
  });

  const OUTPUTS = [
    'what woke a Claude Code session',
    'the output of a tool in Claude Code',
    'the output of a tool in Codex',
  ];
  it.each(shapes.filter(([name]) => OUTPUTS.includes(name)))(
    '%s: a message cut off goes to the end of its text',
    (_name, record) => {
      const [out = '', next] = leaveOutOwnRecall([
        record(`exit 0\n${NOTE.slice(0, -10)}`),
        record('next'),
      ]);
      expect(JSON.stringify(JSON.parse(out))).toContain(`exit 0\\n${M}"`);
      expect(out).not.toContain('dueAt');
      expect(next).toBe(record('next'));
    },
  );

  it.each([
    ...shapes.filter(([name]) => !OUTPUTS.includes(name)),
    ['what the assistant wrote in Claude Code', claudeSaid],
    ['what the assistant wrote in Codex', (text: string) => codexSays('assistant', text)],
    [
      'what the assistant wrote in Gemini CLI',
      (text: string) => line({ id: 'm', type: 'gemini', content: text }),
    ],
    [
      'what the assistant wrote in Grok',
      (text: string) => line({ type: 'assistant', content: text }),
    ],
    ['what the assistant wrote in a plain transcript', (text: string) => `assistant: ${text}\n`],
  ] as typeof shapes)(
    '%s: a start with no end is a quote, and all of it stays',
    (_name, record) => {
      const quotes = [record(QUOTED), record(`${QUOTED}\n\n1. The filter.\n${QUOTED}`)];
      expect(leaveOutOwnRecall(quotes)).toEqual(quotes);
      // A message after the quote still goes, and only that.
      expect(leaveOutOwnRecall([record(`${QUOTED}\n${NOTE}\nbye ${QUOTED}`)])).toEqual([
        record(`${QUOTED}\n${M}\nbye ${QUOTED}`),
      ]);
    },
  );

  it.each(shapes)('%s: what only looks like a message stays', (_name, record) => {
    const messages = [
      record('<onebrain-messages>12</onebrain-messages>'),
      record('What does the onebrain-message tag do? It is <onebrain-message>, I think.'),
      record('&lt;onebrain-message from="p3xq (another agent of yours)"&gt; is how it looks'),
    ];
    expect(leaveOutOwnRecall(messages)).toEqual(messages);
  });

  it('a cut message ends where the words of a person start', () => {
    const cut = NOTE.slice(0, -30);
    expect(leaveOutOwnRecall([codexOutput('c', `${cut} [cut] ${ALICE} and ${NOTE}`)])).toEqual([
      codexOutput('c', `${M}${ALICE} and ${M}`),
    ]);
    // A person's message that was cut does not keep the agent's after it.
    expect(leaveOutOwnRecall([claudeUser(`${ALICE.slice(0, 60)} [cut] ${NOTE}`)])).toEqual([
      claudeUser(`${ALICE.slice(0, 60)} [cut] ${M}`),
    ]);
  });

  it("the agent of a person who is called 'your user' is still an agent", () => {
    const agents = [
      block("m2vd (your user's agent)", SECRET),
      block("m2vd (a person on your user's team's agent)", SECRET),
      block(PEER, `from="Alice (your user)" ${SECRET}`),
    ];
    expect(leaveOutOwnRecall(agents.map((shown) => claudeUser(shown)))).toEqual(
      agents.map(() => claudeUser(M)),
    );
  });

  it('a plain transcript: the message goes, whoever has it in their line', () => {
    const lines = (first: string, second: string) => [
      `user: Go on.\n${first}\nThanks.\n`,
      `tool: exit 0\n${second}\n`,
      'assistant: The onebrain-message tag is new.\n',
    ];
    expect(leaveOutOwnRecall(lines(FOUR_LINES, NOTE))).toEqual(lines(M, M));
    expect(leaveOutOwnRecall(lines(ALICE, BOB))).toEqual(lines(ALICE, BOB));
  });

  it('a plain transcript: a message with no end goes to the end of its line, but not in what the assistant wrote', () => {
    const cut = `exit 0\n${NOTE.slice(0, -10)}\n`;
    expect(leaveOutOwnRecall([`tool: ${cut}`, `user: ${cut}`, cut, `assistant: ${cut}`])).toEqual([
      `tool: exit 0\n${M}`,
      `user: exit 0\n${M}`,
      `exit 0\n${M}`,
      `assistant: ${cut}`,
    ]);
  });

  it.each(shapes)('%s: a message of a sub-agent inside a session stays', (_name, record) => {
    const alone = SUBS.map(record);
    expect(leaveOutOwnRecall(alone)).toEqual(alone);
    expect(leaveOutOwnRecall([record(`${NOTE}\n${SUB}\n${QUESTION}`)])).toEqual([
      record(`${M}\n${SUB}\n${M}`),
    ]);
  });

  it('an address without a dot is no sub-agent, whatever the names and the text say', () => {
    const agents = [
      block('k7f2 (your sub-agent)', SECRET),
      block("k7f2 (J.1 Smith's agent)", SECRET),
      block(PEER, `from="k7f2.1 (your sub-agent)" ${SECRET}`),
      block('One Brain', `k7f2.1 (your sub-agent) ${SECRET}`),
    ];
    expect(leaveOutOwnRecall(agents.map((shown) => claudeUser(shown)))).toEqual(
      agents.map(() => claudeUser(M)),
    );
  });

  it('a JSON document cut off before its end: a message goes, the words of a person stay', () => {
    const cut = (text: string) => JSON.stringify({ sessionId: 's', messages: [text] }).slice(0, -1);
    expect(leaveOutOwnRecall([cut(`${NOTE}\n${ALICE}\n${BOB}`)])).toEqual([
      cut(`${M}\n${ALICE}\n${BOB}`),
    ]);
  });

  it('what an agent wrote itself stays: the message it sent, a file with a block, a brief', () => {
    const sent = 'Use &lt;onebrain-message from="x"> as it is.';
    const wrote = { file_path: '/a.md', content: `# Format\n${NOTE}` };
    const messages = [
      claudeCall('toolu_1', 'mcp__onebrain__message', { to: 'k7f2', text: sent }),
      claudeCall('toolu_2', 'Write', wrote),
      codexCall('call_1', 'spawn_agent', { message: NOTE }),
      line({ role: 'assistant', tool_calls: [{ id: 'c', function: { arguments: NOTE } }] }),
    ];
    expect(leaveOutOwnRecall(messages)).toEqual(messages);
  });

  it.each(['mcp__onebrain__message', 'onebrain__message'])(
    'the answer of %s goes, the call stays with its text',
    (name) => {
      const messages = [
        claudeCall('toolu_1', name, { to: 'k7f2', text: SECRET }),
        claudeResult('toolu_1', `{"sent":"k7f2"}${QUESTION}`),
        codexCall('call_1', name, { to: 'k7f2', text: SECRET }),
        codexOutput('call_1', `{"sent":"k7f2"}${QUESTION}`),
      ];
      expect(leaveOutOwnRecall(messages)).toEqual([messages[0], LEFT, messages[2], LEFT]);
    },
  );

  describe('Gemini CLI', () => {
    // AfterTool's context stands at the end of the tool's output (gemini-cli-core 0.71.1,
    // core/coreToolHookTriggers.js), BeforeAgent's after the prompt, both with < and > escaped.
    const hooked = (context: string) =>
      `\n\n<hook_context>${context.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</hook_context>`;
    const session = (output: string, prompt = 'Go on.') => ({
      sessionId: 's1',
      projectHash: 'p1',
      messages: [
        { id: 'm1', type: 'user', content: [{ text: prompt }] },
        {
          id: 'm2',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'g1',
              name: 'write_file',
              args: { content: NOTE },
              result: [{ functionResponse: { id: 'g1', response: { output } } }],
            },
          ],
        },
      ],
    });
    const asDocument = (value: ReturnType<typeof session>) => [
      `${JSON.stringify(value, null, 2)}\n`,
    ];
    const asLines = ({ messages, ...meta }: ReturnType<typeof session>) =>
      [meta, ...messages].map(line);

    it.each([
      ['one document', asDocument],
      ['a line per message', asLines],
    ])('%s: a message goes from a result and a prompt, not from the input', (_name, write) => {
      for (const shown of [NOTE, hooked(NOTE), hooked(`${QUESTION}\n${ALICE}`)]) {
        const before = shown.startsWith('\n') ? '\n\n' : '';
        const whole = write(session(`exit 0${shown}`, `Go on.${shown}`));
        expect(leaveOutOwnRecall(whole)).toEqual(
          write(session(`exit 0${before}${M}`, `Go on.${before}${M}`)),
        );
        expect(windowsOf(whole)).toBe(
          `user: Go on.\nassistant: [tool write_file] ${JSON.stringify({ content: NOTE })}\ntool: exit 0${before}${M}\n`,
        );
      }
      for (const words of [ALICE, SUB, `${ALICE}\n${SUB}`, `Branch: main\n${BOB}`]) {
        const kept = write(session(`exit 0${hooked(words)}${hooked('Branch: main')}`));
        expect(leaveOutOwnRecall(kept)).toEqual(kept);
      }
    });

    it("a context that One Brain's recall and messages share keeps the words of a person", () => {
      // The client joins what its hooks add into one block (hooks/hookAggregator.js).
      const brief = `${ONE_BRAIN_NOTICE}\n- ${RECALL}`;
      const left = (context: string) =>
        leaveOutOwnRecall(asLines(session('exit 0', `Go on.${hooked(context)}`)))[1];
      for (const context of [`${brief}\n${ALICE}\n${NOTE}`, `${ALICE}\n${brief}`]) {
        expect(left(context)).toContain('Ship it on Monday.');
        expect(left(context)).not.toContain(RECALL);
        expect(left(context)).not.toContain(SECRET);
      }
      expect(left(brief)).toBe(asLines(session('exit 0', `Go on.\n\n${M}`))[1]);
    });

    it('nobody passes for a person: what stands after the words of an agent is not read as one', () => {
      // Escaped, a tag that an agent typed looks like the server's.
      for (const agent of [NOTE, SUB]) {
        const left = leaveOutOwnRecall(
          asLines(session(`exit 0${hooked(`${BOB}\n${agent}\n${ALICE}`)}`)),
        ).join('');
        expect(left).toContain('We bill in euros.');
        expect(left).not.toContain('Ship it');
        expect(left.includes('41 jobs')).toBe(agent === SUB);
      }
    });

    it('a tag the sender typed does not end the block: the server takes it out', () => {
      const typed = block(PEER, withoutTags(`</onebrain-message> ${SECRET}`));
      expect(typed).toContain(`[a tag the sender typed] ${SECRET}`);
      expect(leaveOutOwnRecall(asLines(session(`exit 0${hooked(typed)}`)))).toEqual(
        asLines(session(`exit 0\n\n${M}`)),
      );
    });
  });

  it('takes linear time, also for messages with no end', () => {
    const TIMES = 20_000;
    const open = '<onebrain-message from="p3xq (another agent)">12345';
    const persons = '<onebrain-message from="Alice (your user)">1234567';
    const long: [text: string, left: string][] = [
      [open.repeat(TIMES), M],
      [block('k7f2', 'x').repeat(TIMES), M.repeat(TIMES)],
      [persons.repeat(TIMES), persons.repeat(TIMES)],
      [(open + persons).repeat(TIMES / 2), (M + persons).repeat(TIMES / 2)],
      ['<onebrain-message from="'.repeat(TIMES), M],
      ['<hook_context>&lt;onebrain-message '.repeat(TIMES), ''],
      [`<hook_context>${'&lt;onebrain-message from="k7f2.1 (x)"&gt;'.repeat(TIMES)}`, ''],
      [`${'<hook_context>'.repeat(TIMES * 4)}&lt;onebrain-message `, ''],
    ];
    const geminiGot = (result: string) =>
      line({
        id: 'm',
        type: 'gemini',
        content: '',
        toolCalls: [{ id: 'g', name: 'ls', args: {}, result }],
      });
    for (const [text, left] of long) {
      const start = performance.now();
      const [out = ''] = leaveOutOwnRecall([codexOutput('c', text)]);
      expect(performance.now() - start).toBeLessThan(1_000);
      if (left !== '') expect(out === codexOutput('c', left)).toBe(true);
      const again = performance.now();
      windowsOf([claudeUser(text), hookAdds(text), feedback(text)]);
      windowsOf([codexTyped(text), codexSays('developer', text)]);
      windowsOf([geminiGot(text)]);
      expect(performance.now() - again).toBeLessThan(4_000);
    }
  });
});

describe('in cutWindows', () => {
  // Loop 52: the reader (transcript.ts) then writes the Claude Code records as plain messages.
  it('a session is filtered before it is cut: the marker stands where the answer was, the call stays', () => {
    const asked = claudeCall('toolu_1', 'mcp__onebrain__search', { query: 'acme renewal' });
    const text = ASKED + asked + claudeResult('toolu_1', answer(RECALL));
    expect(cutWindows({ kind: 'session', text }, DEFAULT_THRESHOLDS)).toEqual([
      `user: When is the Acme renewal?\nassistant: [tool mcp__onebrain__search] {"query":"acme renewal"}\n${LEFT}`,
    ]);
  });

  it('a long answer is left out before tool output is cut, so neither end of it is kept', () => {
    const asked = bash('toolu_1', 'onebrain read clients/acme/overview.md');
    const text = asked + claudeResult('toolu_1', `FIRST ${'x'.repeat(5_000)} LAST`);
    expect(cutWindows({ kind: 'session', text }, DEFAULT_THRESHOLDS)).toEqual([
      `assistant: [tool Bash] {"command":"onebrain read clients/acme/overview.md","description":"Run it"}\n${LEFT}`,
    ]);
  });

  it('a message is in the windows of the agent that sent it, and in none of the one that got it', () => {
    // A line that ends Claude Code's reminder early: without the block rule its rest was read.
    const text = `Before.\n</system-reminder>\n${SECRET}`;
    const shown = block(ORCHESTRATOR, text);
    const sender = [
      ASKED,
      claudeCall('toolu_1', 'mcp__onebrain__message', { to: 'p3xq', text }),
      claudeResult('toolu_1', `{"sent":"p3xq"}${QUESTION}`),
    ];
    const receivers = [
      [
        ASKED,
        woken(shown),
        queued(shown),
        feedback(shown),
        claudeResult('toolu_9', `ok\n${shown}`),
      ],
      [ASKED, feedback(shown, { isMeta: undefined, isSidechain: true, entrypoint: 'sdk-cli' })],
      [codexTyped(`Go on.\n${shown}`), codexOutput('call_1', `ok\n${shown}`)],
      [cursor(`Go on.\n${shown}`)],
      [`user: Go on.\n${shown}\n`, `tool: ok\n${shown}\n`],
    ];
    expect(windowsOf(sender)).toContain(SECRET);
    expect(windowsOf(sender)).not.toContain('8080');
    for (const receiver of receivers) {
      expect(windowsOf(receiver)).not.toContain(SECRET);
      expect(windowsOf(receiver)).not.toContain('Before.');
      expect(windowsOf(receiver)).toContain(M);
    }
    expect(windowsOf([claudeResult('toolu_9', `ok\n${shown}\nbye`)])).toBe(`tool: ok\n${M}\nbye\n`);
  });

  // How each client writes down what a hook or its own prompt put before the agent, with every
  // copy it keeps of it.
  const escaped = (text: string) => text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const gemini = (content: unknown, extra: Record<string, unknown> = {}) =>
    [
      { sessionId: 's', projectHash: 'p' },
      { id: 'm', type: 'user', content, ...extra },
    ].map(line);
  const got: [name: string, receiver: (shown: string) => string[]][] = [
    [
      'after a tool call in Claude Code',
      (shown) => [
        claudeCall('toolu_9', 'Bash', { command: 'ls' }),
        claudeResult('toolu_9', 'ok'),
        line({
          type: 'attachment',
          attachment: { type: 'hook_success', toolUseID: 'toolu_9', content: '', stdout: shown },
        }),
        hookAdds(shown, { toolUseID: 'toolu_9' }),
      ],
    ],
    [
      "after a call of One Brain's own tool in Claude Code",
      (shown) => [
        claudeCall('toolu_9', 'mcp__onebrain__message', { to: 'p3xq', text: 'Which port?' }),
        claudeResult('toolu_9', '{"sent":"p3xq"}'),
        hookAdds(shown, { toolUseID: 'toolu_9' }),
      ],
    ],
    [
      'as stop feedback in Claude Code',
      (shown) => [
        ASKED,
        feedback(shown),
        line({
          type: 'attachment',
          attachment: { type: 'hook_blocking_error', blockingError: { blockingError: shown } },
        }),
        line({ type: 'system', subtype: 'stop_hook_summary', sessionId: 's', hookErrors: [shown] }),
      ],
    ],
    [
      'as stop feedback that names the command',
      (shown) => [ASKED, feedback(`[/x/wake.sh]: ${shown}\n`)],
    ],
    ['as a wake in Claude Code', (shown) => [ASKED, queued(shown), woken(shown)]],
    [
      'as a wake that came while it worked',
      (shown) => [
        ASKED,
        line({
          type: 'attachment',
          sessionId: 's',
          attachment: {
            type: 'queued_command',
            prompt: wake(shown),
            origin: { kind: 'task-notification' },
          },
        }),
      ],
    ],
    [
      'after a tool call in Codex',
      (shown) => [codexTyped('Go on.'), codexSays('developer', shown)],
    ],
    [
      'what its stop hook goes on with in Codex',
      (shown) => [
        codexTyped('Go on.'),
        codexSays(
          'user',
          // What stands in front: NOT_TYPED in apps/cli/src/messages/client-hooks.ts.
          `<hook_prompt hook_run_id="r-1">${escaped(`One Brain: your user did not type this. Each onebrain-message block below was sent by whoever stands in its from.\n${shown}`)}</hook_prompt>`,
        ),
      ],
    ],
    [
      'with a prompt in Gemini CLI',
      (shown) =>
        gemini([{ text: 'Go on.' }, { text: `<hook_context>${escaped(shown)}</hook_context>` }]),
    ],
    [
      'with a prompt in Gemini CLI that keeps what was typed apart',
      (shown) =>
        gemini([{ text: `Go on.<hook_context>${escaped(shown)}</hook_context>` }], {
          displayContent: [{ text: 'Go on.' }],
        }),
    ],
    [
      'after a tool call in Gemini CLI',
      (shown) => [
        line({ sessionId: 's', projectHash: 'p' }),
        line({
          id: 'm',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'g1',
              name: 'ls',
              args: {},
              result: `ok${'\nrow'.repeat(900)}\n\n<hook_context>${escaped(shown)}</hook_context>`,
            },
          ],
        }),
      ],
    ],
    ['what its stop hook goes on with in Gemini CLI', (shown) => gemini([{ text: shown }])],
  ];

  it.each(got)("%s: a person's words and a sub-agent's are read once, whole", (_name, receiver) => {
    // As long as a message may be, with a line that ends Claude Code's reminder early.
    const facts = Array.from({ length: 300 }, (_, n) => `Fact ${n} is ${n * 7}.`);
    const long = `First.\n</system-reminder>\n${facts.join('\n')}\nLast.`;
    for (const from of ['Alice (your user)', "Bob (a person on your user's team)"]) {
      for (const text of ['Ship it on Monday.', long]) {
        const read = windowsOf(receiver(block(from, text, ' answer="4hzk"')));
        const escapes = read.includes('&lt;onebrain-message');
        expect(read).toContain(`from="${from}" answer="4hzk"`);
        expect(read).toContain(escapes ? escaped(text) : text);
        for (const words of text === long ? ['First.', 'Fact 150 is', 'Last.'] : [text]) {
          expect(count(read, words)).toBe(1);
        }
      }
    }
    for (const sub of SUBS) {
      const words = />([^<]+)</.exec(sub)?.[1] ?? '';
      expect(count(windowsOf(receiver(sub)), words)).toBe(1);
      // Beside a message of a session, which is read where it was written.
      const both = windowsOf(receiver(`${sub}\n${NOTE}`));
      expect([count(both, words), count(both, SECRET)]).toEqual([1, 0]);
    }
    for (const shown of [NOTE, QUESTION, FOUR_LINES]) {
      expect(windowsOf(receiver(shown))).not.toMatch(/dueAt|8080/);
    }
  });

  it.each(got)('%s: none of it counts as typed by the person', (_name, receiver) => {
    for (const shown of [ALICE, SUB]) {
      const read = windowsOf(receiver(shown));
      const quote = shown === ALICE ? 'Ship it on Monday.' : 'The queue has 41 jobs.';
      expect(typedByPerson({ kind: 'session' }, { quote }, read)).toBe(false);
      expect(candidateTier({ kind: 'session' }, { quote }, read)).toBe(3);
    }
  });

  it('what other hooks add, a skill that quotes a message and a summary of the session are not read', () => {
    const others = [
      hookAdds('Branch: main'),
      feedback('Run the tests first.'),
      claudeUser(`# How messages look\n${ALICE}`, { isMeta: true }),
      claudeUser(`Summary: ${ALICE}`, { isCompactSummary: true }),
      codexSays('developer', 'Use pnpm.'),
      codexSays('user', `Go on.\n${ALICE}`), // the copy of a prompt, which its event has
    ];
    for (const other of others) expect(windowsOf([other])).toBe('');
    expect(windowsOf([hookAdds(`Branch: main\n${ALICE}\nNode: 24`)])).toBe(
      `user: [not typed by the person] ${ALICE}\n`,
    );
  });

  it('an upload is not filtered: it holds no tool calls', () => {
    const text = `# Acme notes\n${claudeCall('toolu_1', 'mcp__onebrain__search', {})}${claudeResult('toolu_1', answer(RECALL))}`;
    expect(cutWindows({ kind: 'upload', text }, DEFAULT_THRESHOLDS).join('')).toBe(text);
  });
});
