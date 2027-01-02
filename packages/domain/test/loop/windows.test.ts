import { describe, expect, it } from 'vitest';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { NOT_TYPED, readTranscript } from '../../src/loop/transcript.ts';
import { cutWindows, sessionMessages, windowsOfMessages } from '../../src/loop/windows.ts';

/** A plain transcript as the reader writes it: its `user:` lines typed by no person (F3). */
const marked = (text: string) => text.replace(/^user: /gm, `user: ${NOT_TYPED} `);

// Windows of 25 tokens, so 100 characters; tool output over 60 characters keeps 10 at each end.
const T = { ...DEFAULT_THRESHOLDS, windowTokens: 25, toolOutputMax: 60, toolOutputKeep: 10 };
const LINE_ONE = JSON.stringify({
  type: 'user',
  message: { role: 'user', content: 'run the tests' },
});
const LINE_TWO = JSON.stringify({
  type: 'user',
  message: { content: [{ type: 'tool_result', content: 'ok '.repeat(30) }] },
});
// JSON lines of a client the reader does not know (OpenAI's chat shape): read, and cut, as the lines they are.
const CHAT_ONE = JSON.stringify({
  role: 'user',
  content: 'Run the tests of the export job once more, please.',
});
const CHAT_TWO = JSON.stringify({
  role: 'tool',
  tool_call_id: 'c1',
  content: 'ok '.repeat(30),
});

describe('cutWindows', () => {
  it.each([
    {
      name: 'a short session is one window, the text exactly',
      kind: 'session',
      text: 'user: Any news on Acme?\nassistant: The renewal moved to April.\n',
      // The reader marks a plain transcript's `user:` line as typed by no person (F3).
      windows: [`${marked('user: Any news on Acme?\n')}assistant: The renewal moved to April.\n`],
    },
    {
      name: 'whole messages fill a window until the next one does not fit',
      kind: 'session',
      text: 'user: Which plan is Acme on?\nassistant: Acme is on Growth.\nuser: And who signs for them?\n',
      windows: [
        `${marked('user: Which plan is Acme on?\n')}assistant: Acme is on Growth.\n`,
        marked('user: And who signs for them?\n'),
      ],
    },
    {
      name: 'a message longer than a window is cut after a paragraph',
      kind: 'session',
      text: 'assistant: The renewal moved to April after the call.\n\nFinance wants the invoice sent to Jo from now on.\n',
      windows: [
        'assistant: The renewal moved to April after the call.\n\n',
        'Finance wants the invoice sent to Jo from now on.\n',
      ],
    },
    {
      name: 'a paragraph longer than a window is cut after a sentence',
      kind: 'session',
      text: 'assistant: Acme renewed for a year. The price stays the same. Jo signs for them. Finance gets the invoice.\n',
      windows: [
        'assistant: Acme renewed for a year. The price stays the same. Jo signs for them. ',
        'Finance gets the invoice.\n',
      ],
    },
    {
      name: 'a sentence longer than a window is cut anywhere, at the window size',
      kind: 'session',
      text: `assistant: ${'x'.repeat(150)}\n`,
      windows: [`assistant: ${'x'.repeat(89)}`, `${'x'.repeat(61)}\n`],
    },
    {
      name: 'tool output over toolOutputMax keeps its first and last toolOutputKeep, with a marker line',
      kind: 'session',
      text: `assistant: [tool Bash] {}\ntool: ${'ok '.repeat(30)}\nassistant: All green.\n`,
      windows: [
        'assistant: [tool Bash] {}\ntool: ok o\n[tool output cut: 77 characters]\nok ok ok \n',
        'assistant: All green.\n',
      ],
    },
    {
      name: 'a tool message of exactly toolOutputMax stays whole',
      kind: 'session',
      text: `tool: ${'y'.repeat(53)}\n`,
      windows: [`tool: ${'y'.repeat(53)}\n`],
    },
    {
      name: 'only tool output is cut: a long assistant message stays whole',
      kind: 'session',
      text: `assistant: ${'z'.repeat(70)}\n`,
      windows: [`assistant: ${'z'.repeat(70)}\n`],
    },
    {
      name: 'JSON lines of another client: each line is a message, and a tool output line is cut',
      kind: 'session',
      text: `${CHAT_ONE}\n${CHAT_TWO}\n`,
      windows: [`${CHAT_ONE}\n`, '{"role":"t\n[tool output cut: 119 characters]\n ok ok "}\n'],
    },
    {
      name: 'Claude Code lines: read as plain messages, and the cut of tool output is of its text',
      kind: 'session',
      text: `${LINE_ONE}\n${LINE_TWO}\n`,
      windows: ['user: run the tests\ntool: ok o\n[tool output cut: 76 characters]\n ok ok ok\n'],
    },
    {
      name: 'an upload is cut at headings and paragraphs',
      kind: 'upload',
      text: '# Acme\nThe renewal is in April and the price stays the same.\n\nAcme pays yearly by bank transfer.\n## Contacts\nJo runs finance and signs the renewal.\n',
      windows: [
        '# Acme\nThe renewal is in April and the price stays the same.\n\nAcme pays yearly by bank transfer.\n',
        '## Contacts\nJo runs finance and signs the renewal.\n',
      ],
    },
    {
      name: 'tool output is cut in a session only, never in an upload',
      kind: 'upload',
      text: `tool: ${'ok '.repeat(30)}\n`,
      windows: [`tool: ${'ok '.repeat(30)}\n`],
    },
    {
      name: 'white space only gives no window',
      kind: 'session',
      text: '   \n\n ',
      windows: [],
    },
  ])('$name', ({ kind, text, windows }) => {
    expect(cutWindows({ kind, text }, T)).toEqual(windows);
  });

  it('never splits a character outside the basic plane', () => {
    const text = `a${'\u{1F600}'.repeat(60)}`;
    const windows = cutWindows({ kind: 'upload', text }, T);
    expect(windows.map((window) => window.length)).toEqual([99, 22]);
    expect(windows.join('')).toBe(text);
    for (const window of windows) expect(() => encodeURIComponent(window)).not.toThrow(); // throws on half a pair
  });

  it('keeps every window within the budget, and the windows join back into the text, for both kinds', () => {
    const text = Array.from(
      { length: 60 },
      (_, i) =>
        `${i % 2 ? 'assistant' : 'user'}: ${'word '.repeat(i % 37)}.\n${i % 5 === 0 ? '\n' : ''}`,
    ).join('');
    for (const kind of ['session', 'upload']) {
      const windows = cutWindows({ kind, text }, T);
      expect(windows.every((window) => Math.ceil(window.length / 4) <= T.windowTokens)).toBe(true);
      expect(windows.join('')).toBe(kind === 'session' ? marked(text) : text);
    }
  });

  it('reads a Claude Code session as plain messages, its harness records left out, and gives the same windows twice', () => {
    const meta = {
      sessionId: 's-1',
      uuid: 'u-1',
      timestamp: '2026-11-16T09:00:00.000Z',
      cwd: '/w',
    };
    const said = (role: string, content: unknown) => ({
      ...meta,
      type: role,
      message: { role, content },
    });
    const text = [
      { ...meta, type: 'queue-operation', operation: 'enqueue', content: 'Which plan is Acme on?' },
      { ...meta, type: 'attachment', attachment: { type: 'skill_listing', content: '- review' } },
      said('user', 'Which plan is Acme on?'),
      said('assistant', [
        { type: 'thinking', thinking: 'The plan file may say.' },
        { type: 'text', text: 'Acme is on Growth since March.' },
      ]),
      { ...meta, type: 'system', subtype: 'turn_duration', durationMs: 900 },
      said('user', 'And who signs the renewal for them?'),
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join('');
    const windows = cutWindows({ kind: 'session', text }, T);
    expect(windows).toEqual([
      'user: Which plan is Acme on?\nassistant: Acme is on Growth since March.\n',
      'user: And who signs the renewal for them?\n',
    ]);
    expect(cutWindows({ kind: 'session', text }, T)).toEqual(windows);
  });

  it('cuts at 12,000 tokens, 48,000 characters, by default', () => {
    const windows = cutWindows({ kind: 'upload', text: 'a. '.repeat(20_000) }, DEFAULT_THRESHOLDS);
    expect(windows.map((window) => window.length)).toEqual([48_000, 12_000]);
  });

  it('cuts a session through its messages: what is left out of them is in no window (task 27)', () => {
    const tool = `tool: ${'ok '.repeat(30)}\n`;
    const text = `${LINE_ONE}\nuser: run the tests\n${tool}assistant: All green.\n`;
    const messages = sessionMessages(text);
    expect(messages).toEqual([
      `${LINE_ONE}\n`,
      'user: run the tests\n',
      tool,
      'assistant: All green.\n',
    ]);
    // A Claude Code line among them is read as a plain message first (transcript.ts).
    expect(windowsOfMessages(readTranscript(messages, T), T)).toEqual(
      cutWindows({ kind: 'session', text }, T),
    );
    const without = windowsOfMessages(
      messages.filter((message) => message !== tool),
      T,
    );
    expect(without.join('')).toBe(`${LINE_ONE}\nuser: run the tests\nassistant: All green.\n`);
  });
});
