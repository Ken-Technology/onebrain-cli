import { describe, expect, it } from 'vitest';
import { slim } from '../../../../apps/cli/src/capture/slim.ts';
import {
  leaveOutOwnRecall,
  ONE_BRAIN_CLI_READS,
  ONE_BRAIN_MCP_TOOLS,
  ONE_BRAIN_NOTICE,
  OWN_RECALL_MARKER,
} from '../../src/loop/own-recall.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { NOT_TYPED, readTranscript } from '../../src/loop/transcript.ts';
import { cutWindows, sessionMessages } from '../../src/loop/windows.ts';
import { FIXTURES } from './slim-fixture.ts';

// The client's slimmer against the server's own reader: a slimmed session reads as the whole one.
const small = { ...DEFAULT_THRESHOLDS, windowTokens: 300 };
const read = (text: string) => {
  const messages = sessionMessages(text).filter((message) => message !== ''); // an empty upload has none
  const turns = readTranscript(leaveOutOwnRecall(messages), DEFAULT_THRESHOLDS);
  return {
    turns,
    typed: turns.filter((turn) => turn.startsWith('user:') && !turn.includes(NOT_TYPED)),
    windows: cutWindows({ kind: 'session', text }, DEFAULT_THRESHOLDS),
    smallWindows: cutWindows({ kind: 'session', text }, small),
  };
};
const slimmed = (client: string, text: string) =>
  new TextDecoder().decode(slim(client, Buffer.from(text)));
const bytes = (text: string) => Buffer.byteLength(text);
const line = (record: unknown) => `${JSON.stringify(record)}\n`;

describe('a slimmed transcript reads as the whole one', () => {
  it.each(FIXTURES)('$name: the same turns, speakers, typed lines and windows', (fixture) => {
    const out = slimmed(fixture.client, fixture.text);
    expect(read(out)).toEqual(read(fixture.text));
    expect(read(out).turns).not.toEqual([]);
    const [before, after] = [bytes(fixture.text), bytes(out)];
    console.log(`${fixture.name}: ${before} -> ${after} bytes, ${percent(after, before)} saved`);
    expect(after).toBeLessThanOrEqual(before);
    expect(slimmed(fixture.client, out)).toBe(out); // slimming twice changes nothing
  });

  it.each(FIXTURES)('$name: every tail reads as the same tail of the whole', (fixture) => {
    const messages = sessionMessages(fixture.text);
    for (let from = 1; from < messages.length; from++) {
      const tail = messages.slice(from).join('');
      expect(read(slimmed(fixture.client, tail)), `from message ${from}`).toEqual(read(tail));
    }
  });

  it.each(FIXTURES)('$name: every line alone reads as it did', (fixture) => {
    for (const [at, message] of sessionMessages(fixture.text).entries()) {
      expect(read(slimmed(fixture.client, message)), `message ${at}`).toEqual(read(message));
    }
  });

  // The marker the server puts in place of an answer does not say whose session it is. When no
  // other record does, the server takes the lines for plain text and reads the marker.
  it.each([
    [
      'claude-code',
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't', content: ONE_BRAIN_NOTICE }],
        },
      },
      { type: 'last-prompt', sessionId: 's' },
    ],
    [
      'codex',
      {
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'c', output: ONE_BRAIN_NOTICE },
      },
      { type: 'turn_context', payload: {} },
    ],
  ])(
    "%s: One Brain's answers and records that are not read still read as nothing",
    (client, ...records) => {
      const [answer, other] = records.map(line) as [string, string];
      for (const text of [answer + other, other + answer, answer + other + answer]) {
        expect(read(text).turns).toEqual([]);
        expect(read(slimmed(client, text))).toEqual(read(text));
      }
    },
  );

  it("knows every call the server takes for One Brain's own, in a record that is not read", () => {
    const calls = [
      ...ONE_BRAIN_MCP_TOOLS.map((tool) => ({ name: `mcp__onebrain__${tool}`, input: {} })),
      ...ONE_BRAIN_CLI_READS.flatMap((command) =>
        [
          `cd x && onebrain --workspace acme ${command} foo | head`,
          `npx @useonebrain/cli@0.2.0 ${command}`,
          `npx @useonebrain/cli ${command}`,
          `node /x/@useonebrain/cli/dist/index.js ${command}`,
          `node apps/cli/src/index.ts ${command}`,
        ].map((ran) => ({ name: 'Bash', input: { command: ran } })),
      ),
    ];
    const record = { sessionId: 's', pad: 'x'.repeat(600) };
    for (const call of calls) {
      const content = [{ type: 'tool_use', id: 't-1', ...call }];
      const answer = [{ type: 'tool_result', tool_use_id: 't-1', content: 'a memory' }];
      const text =
        line({ ...record, type: 'api-request-blob', message: { content } }) +
        line({ ...record, type: 'user', message: { content: 'hello' } }) +
        line({ ...record, type: 'user', message: { content: answer } });
      expect(read(text).turns.at(-1), JSON.stringify(call)).toBe(`${OWN_RECALL_MARKER}\n`);
      expect(read(slimmed('claude-code', text)), JSON.stringify(call)).toEqual(read(text));
    }
  });
});

const percent = (after: number, before: number) => `${(100 - (100 * after) / before).toFixed(1)}%`;
