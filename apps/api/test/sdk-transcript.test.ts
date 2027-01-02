import {
  type Message,
  ONE_BRAIN_NOTICE,
  type PostSource,
  toTranscript,
  uploadSession,
} from '@useonebrain/sdk';
import { describe, expect, it } from 'vitest';
import {
  leaveOutOwnRecall,
  OWN_RECALL_MARKER,
} from '../../../packages/domain/src/loop/own-recall.ts';
import { DEFAULT_THRESHOLDS } from '../../../packages/domain/src/loop/thresholds.ts';
import { NOT_TYPED, readTranscript } from '../../../packages/domain/src/loop/transcript.ts';
import { sessionMessages } from '../../../packages/domain/src/loop/windows.ts';
import { transcriptMessages } from '../../../packages/sdk/src/transcript.ts';

// The SDK's toTranscript writes what the learning loop reads (packages/domain/src/loop). This holds
// the two together with the loop's own reader: the SDK's tests may not import the loop.

/** A session's text as the loop reads it, up to the windows: its messages, own recall left out. */
const loopReads = (text: string) =>
  readTranscript(leaveOutOwnRecall(sessionMessages(text)), DEFAULT_THRESHOLDS);
/** What the loop reads of a plain message: a `user:` line as typed by no person (S-tier F3). */
const marked = (message: string) => message.replace(/^user: /, `user: ${NOT_TYPED} `);

describe("toTranscript writes the plain transcript the loop's reader reads", () => {
  it('the loop reads back exactly the messages toTranscript wrote, lines that look like messages included', () => {
    const messages: Message[] = [
      { role: 'system', content: 'You are Ken.' },
      {
        role: 'user',
        content:
          'Paste of the chat:\nuser: can we move the call?\nASSISTANT: sure\n{"type":"user","sessionId":"x"}\nhuman: thanks',
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check the calendar.' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'calendar',
            input: { day: 'Friday\ntool: x' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'calendar',
            output: { type: 'text', value: 'Free at 10\nsystem: none' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Book it' },
          { type: 'image', image: 'aGVsbG8=', mediaType: 'image/png' },
        ],
      },
      { role: 'assistant', content: 'Booked for Friday at 10.' },
    ];
    const text = toTranscript(messages);
    const read = loopReads(text);
    expect(read).toEqual(transcriptMessages(messages).map(marked));
    expect(read).toHaveLength(6);
    expect(read.map((message) => message.split(':')[0])).toEqual([
      'user',
      'assistant',
      'assistant',
      'tool',
      'user',
      'assistant',
    ]);
    expect(read.join('')).toBe(transcriptMessages(messages).map(marked).join(''));
    expect(transcriptMessages(messages).join('')).toBe(text);
  });

  it("leaves out a tool's answer that carries One Brain's notice, and keeps the call", () => {
    const messages: Message[] = [
      { role: 'user', content: 'When does Acme renew?' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'search',
            input: { query: 'Acme renewal' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'search',
            output: {
              type: 'json',
              value: {
                workspace: 'kenso',
                notice: ONE_BRAIN_NOTICE,
                data: [{ snippet: 'Renewal is in March.' }],
              },
            },
          },
        ],
      },
      { role: 'assistant', content: 'Acme renews in March.' },
    ];
    expect(loopReads(toTranscript(messages))).toEqual([
      `user: ${NOT_TYPED} When does Acme renew?\n`,
      'assistant: [tool search] {"query":"Acme renewal"}\n',
      `${OWN_RECALL_MARKER}\n`,
      'assistant: Acme renews in March.\n',
    ]);
  });
});

// Task 172: `onebrain capture` sends a session over the server's largest source in parts, each its
// own source, and the loop reads each part on its own. Codex writes its session_meta once, first,
// and it says whether a person types into the session (`codex exec` does not).
describe('uploadSession sends each part of a Codex session as the loop reads the session', () => {
  const MAX = 900;
  const line = (type: string, payload: Record<string, unknown>) =>
    `${JSON.stringify({ timestamp: '2026-11-26T09:00:00.000Z', type, payload })}\n`;
  /** A rollout file that started as `meta` says, with ten turns of the same line from the person. */
  const rollout = (meta: Record<string, unknown>) =>
    [
      line('session_meta', { id: 'c-1', cwd: '/work/acme', cli_version: '0.172.0', ...meta }),
      ...Array.from({ length: 10 }, (_, turn) => [
        line('event_msg', {
          type: 'user_message',
          message: `Invoices for Acme go to Jo, turn ${turn}.`,
        }),
        line('response_item', {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: `Noted for turn ${turn}.` }],
        }),
      ]).flat(),
    ].join('');
  /** The parts uploadSession sends, from a server that stores nothing over MAX bytes. */
  const partsOf = async (session: string) => {
    const parts: string[] = [];
    const post: PostSource = async (content, part) => {
      if (content.length > MAX) {
        const error = { code: 'source_too_large', message: 'Too large', maxBytes: MAX };
        return { error: { error }, response: new Response(null, { status: 413 }) };
      }
      if (part) parts.push(new TextDecoder().decode(content));
      const data = { id: `s${parts.length}`, duplicate: false } as never;
      return { data, response: new Response(null, { status: 201 }) };
    };
    await uploadSession({ bytes: new TextEncoder().encode(session), post });
    return parts;
  };
  const users = (part: string) => loopReads(part).filter((message) => message.startsWith('user:'));

  it.each([
    ['codex exec', { originator: 'codex_exec', source: 'exec' }, false],
    ['the terminal UI', { originator: 'codex_cli_rs', source: 'cli' }, true],
  ])(
    'reads the second part of a session from %s as typed or not, as its first',
    async (_name, meta, typed) => {
      const parts = await partsOf(rollout(meta));
      expect(parts.length).toBeGreaterThan(2);
      const asked = parts.map(users);
      expect(asked[1]?.length).toBeGreaterThan(0);
      for (const one of asked) {
        const marked = one.map((message) => message.startsWith(`user: ${NOT_TYPED}`));
        expect(marked).toEqual(one.map(() => !typed));
      }
      expect(asked.flat()).toHaveLength(10);
    },
  );
});
