// DEV-33603: every expression in src/messages that runs over a text an agent, a file or a page
// wrote, on texts made of its own special signs. Each text alone takes under 50 ms (busy-texts.ts).
//
// Not here, as each is one class or one literal in a single pass, or tied to both ends of a short
// name: what reads the name of a file, an id, an address or a number (client-hooks.ts, line.ts,
// mail.ts, moved.ts, own-sessions.ts, sub-agents.ts, wake.ts), the words of a process as the system
// lists them, a line of a transcript, the three dots of a piece in search.ts, and what git answers
// in ran.ts and touched.ts.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cleaned } from '../src/messages/clean.ts';
import type { Mail } from '../src/messages/mail.ts';
import { namedBy } from '../src/messages/ran.ts';
import { holdsPerson, shown } from '../src/messages/show.ts';
import { answerTo } from '../src/messages/wake.ts';
import { busyTexts, MOST_MS, SIGNS, slowest } from './busy-texts.ts';

const mail: Mail = {
  id: 'm1',
  to: '',
  agent: 'k7f2',
  kind: 'answer',
  wake: true,
  show: '',
  sentAt: '',
};
const COMMAND = [
  ...['<<', '<<A', '<<-', "<<'A'", 'A', '"', "'", '\\', '$a', 'a=', ' ', '\n', '\t', '>', '>>'],
  ...['&', '&&', '|', ';', '-', '-C ', '-i', 'sed ', 'find ', 'git ', 'sudo ', 'timeout 1 ', '('],
  ...['{', '~/', '2>&1', '/', 'x', ',', '=', '#', '*', `$${'{a}'}`],
];
const TAG = [
  '<onebrain-message from="',
  '"',
  ' (your user)',
  ' answer="',
  '">',
  '>',
  '\n',
  '(',
  ' ',
];
/** A command of this many signs that is one of these, again and again, behind a start. */
const long = (start: string, part: string, size = SIGNS): string =>
  (start + part.repeat(Math.ceil(size / part.length))).slice(0, size);
/** Words that each hold the one before ten times. A shell that only prints them sets nothing. */
function growing(size = SIGNS): string {
  let command = 'echo "v0=xxxxxxxxxx"';
  for (let n = 1; command.length < size - 60; n++) command += ` "v${n}=${`$v${n - 1}`.repeat(10)}"`;
  return command;
}
/** What was slow in ran.ts, of this many signs: each took longer with the square of them, or worse. */
const slow = (size = SIGNS): string[] => [
  long('<<', 'A', size),
  long('', '<<A', size),
  long('x\n', '<<A ', size),
  long('a=', '"1"1', size),
  long('git ', '-x ', size),
  growing(size),
];

/** What is timed: its name with the expressions it runs, its texts, and the run. */
const TIMED: [name: string, texts: string[], run: (text: string) => unknown][] = [
  ['namedBy: all that takes a command apart (ran.ts)', [...busyTexts(COMMAND), ...slow()], namedBy],
  ['holdsPerson: PERSON at each line (show.ts)', busyTexts(TAG), holdsPerson],
  [
    'shown: the half emoji where a message is cut (show.ts)',
    busyTexts(['😀', '\ud83d', 'x', '</onebrain-message>'], 12_000, 40),
    (show) => shown([{ ...mail, show }]),
  ],
  [
    'answerTo: the tag of an answer (wake.ts)',
    busyTexts(TAG),
    (show) => answerTo({ ...mail, show }),
  ],
  [
    'cleaned: each text of what a command prints (clean.ts)',
    busyTexts([...TAG, ')', '$', '@', "'s", ',', 'agent', '%3c', ' from=', '\u200b'], SIGNS, 100),
    (text) => cleaned({ kind: 'note', who: 'Bob', text }),
  ],
];

describe('a text made to keep an expression of the command line busy', () => {
  it.each(TIMED)('%s', (name, texts, run) => {
    const [ms, text] = slowest(texts, run);
    // BUSY_TIMES=<file> keeps the slowest of each, for a report.
    const kept = process.env.BUSY_TIMES;
    if (kept) appendFileSync(kept, `${ms.toFixed(1).padStart(6)} ms  ${name}\n`);
    expect(ms, text).toBeLessThan(MOST_MS);
  });

  it('and a command of ten times the signs takes ten times as long, not a hundred', () => {
    const [ms, text] = slowest(slow(10 * SIGNS), namedBy);
    expect(ms, text).toBeLessThan(10 * MOST_MS);
  });
});
