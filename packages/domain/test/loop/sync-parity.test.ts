import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerSession } from '../../../../apps/cli/src/capture/state.ts';
import { targetOf } from '../../../../apps/cli/src/capture/target.ts';
import type { Io } from '../../../../apps/cli/src/client.ts';
import { connect } from '../../../../apps/cli/src/client.ts';
import { syncCaptures } from '../../../../apps/cli/src/commands/capture.ts';
import { signedIn } from '../../../../apps/cli/test/helpers.ts';
import { leaveOutOwnRecall } from '../../src/loop/own-recall.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { readTranscript } from '../../src/loop/transcript.ts';
import { sessionMessages } from '../../src/loop/windows.ts';
import { redact } from '../../src/redaction/index.ts';
import { FIXTURES } from './slim-fixture.ts';

// What onebrain capture --sync posts, against the server's own reader: a session that arrives in
// parts, each cut where a turn ends as hooks cut it, reads as the same session sent whole.
const turnsOf = (text: string) =>
  readTranscript(leaveOutOwnRecall(sessionMessages(text)), DEFAULT_THRESHOLDS);

const CONFIG = { captureFolder: 'sessions', sourceMaxBytes: 8_000_000, captureSessions: 'all' };
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Sends a transcript that grows by one of `pieces` before each sender, and answers what arrived. */
async function send(client: string, pieces: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-parity-'));
  homes.push(home);
  signedIn(home); // before anything is said: what is from before that is never sent
  const path = join(home, 's1.jsonl');
  const arrived: { ref: string; text: string }[] = [];
  const answer = (async (input: Request) => {
    // A team that sends automated runs too: one of the recorded sessions is of `codex exec`.
    if (input.method === 'GET') return Response.json(CONFIG);
    const form = await input.formData();
    const text = await new Response(form.get('content')).text();
    arrived.push({ ref: String(form.get('externalRef')), text });
    return Response.json({ id: 's', folder: 'sessions' }, { status: 201 });
  }) as typeof fetch;
  const io = {
    stdout: () => {},
    stderr: () => {},
    home,
    env: {},
    client: async () => ({ api: connect('http://onebrain.test', 'tok', answer), workspace: 'w' }),
  } as unknown as Io;
  const { id: target, connection } = targetOf(io);
  let clock = Date.now();
  for (const piece of pieces) {
    appendFileSync(path, piece);
    registerSession(home, {
      client,
      sessionId: 's1',
      path,
      cwd: home,
      target,
      connection,
      private: false,
      ended: true,
    });
    const sleep = async (ms: number) => {
      clock += ms;
    };
    expect(await syncCaptures(io, { now: () => clock, sleep })).toBe(0);
  }
  return arrived;
}

/** Where a turn starts: before what a person typed, or before a call. An answer never starts one. */
const startsTurn = (line: string) =>
  /"payload":\{"type":"(?:user_message|function_call|custom_tool_call)"/.test(line);

describe('a Codex session sent in three parts', () => {
  // The recorded session has one turn, too few for three parts.
  it.each(FIXTURES.filter(({ client, text }) => client === 'codex' && turnsOf(text).length > 3))(
    '$name: is one session, with the turns of the whole',
    async ({ client, text }) => {
      const lines = text.split(/(?<=\n)/);
      const cuts = lines.flatMap((line, at) => (at > 1 && startsTurn(line) ? [at] : []));
      expect(cuts.length).toBeGreaterThan(2);
      const whole = await send(client, [text]);
      const turns = turnsOf(whole[0]?.text ?? '');
      expect([whole.length, turns]).toEqual([1, turnsOf(text)]);
      for (const [n, second] of cuts.slice(0, -1).entries()) {
        const third = cuts[n + 1];
        const parts = await send(client, [
          lines.slice(0, second).join(''),
          lines.slice(second, third).join(''),
          lines.slice(third).join(''),
        ]);
        const refs = ['codex:s1', 'codex:s1#part-2', 'codex:s1#part-3'];
        expect(parts.map((part) => part.ref)).toEqual(refs);
        expect(parts.flatMap((part) => turnsOf(part.text))).toEqual(turns);
        // The server masks what arrives once more: that changes nothing.
        for (const part of parts) {
          expect(redact(part.text, { toolOutput: true }).text).toBe(part.text);
        }
      }
    },
  );
});

it('a prompt of Gemini CLI that goes up alone, as its answer takes long, is read', async () => {
  const text = FIXTURES.find(({ name }) => name === 'gemini, lines')?.text ?? '';
  const lines = text.split(/(?<=\n)/).filter(Boolean);
  // The last two are what a person typed and its answer.
  const parts = await send('gemini', [lines.slice(0, -2).join(''), ...lines.slice(-2)]);
  expect(parts.map((part) => part.ref)).toEqual([
    'gemini:s1',
    'gemini:s1#part-2',
    'gemini:s1#part-3',
  ]);
  expect(parts.flatMap((part) => turnsOf(part.text))).toEqual(turnsOf(text));
});
