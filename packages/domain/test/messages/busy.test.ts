// DEV-33603: every expression in src/messages, and in tags.ts of the SDK, that runs over a text an
// agent, a person, a file or a page wrote, on texts made of its own special signs. Each text alone
// takes under 50 ms (busy-texts.ts). That of our words for a sender is in words.test.ts.
//
// Not here: what one class or one literal does in a single pass and only a call with a database
// reaches: the `\s+` of find.ts, person.ts, summaries.ts and board-rows.ts, and the first line and
// the half emoji there.
//
// DEV-33779: what reads a model's answer in summary-words.ts is timed as well, at half of the
// 200,000 characters an endpoint may send (models/parse.ts): all of them take 13 ms on a quiet
// machine, which leaves a slow one too little room. The model reads what agents wrote, so whoever
// writes a message can steer its answer, and the worker does every workspace's work: REFUSAL took
// 190 ms for 8,000 question marks, the expression of withoutNow did not come back for a `now` of
// fifty "](T1)", and a summary of "Done. " over and over filled the stack.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADDRESS } from '../../src/messages/address.ts';
import { pieceOf, searchWords } from '../../src/messages/search.ts';
import { wordsAndNames } from '../../src/messages/stems.ts';
import {
  briefWords,
  jobContent,
  jobName,
  jobWords,
  type Shown,
  stateOf,
  talkContent,
  talkWords,
} from '../../src/messages/summary-words.ts';
import {
  agentLine,
  overlapText,
  saysNothing,
  show,
  showPerson,
  withoutTags,
  withoutTagsOf,
} from '../../src/messages/words.ts';
import { busyTexts, fastest, MOST_MS, slowest } from './busy-texts.ts';

const LABEL = ['(', ')', '<', '>', '$', '@', "'s", ' ', '\u200b', ',', 'your', 'user', 'agent'];
const TAG = [
  ...['<', '>', '&lt;', '&amp;', '&#60;', '&#x3c;', '\\u003c', '%3c', 'onebrain', '-message'],
  ...['onebrain-message', ' from=', 'from="(', '"', "'", '(', ')', 'your ', '/', ' a="b', '[/'],
  ...['o n e b r a i n', '\u200b', ' ', '=', '<onebrain-message ', '0nebra1n', '\n', 'x'],
];
const WORDS = ['a', 'B', 'aB', 'é', '1', '.', '/', '_', '-', '#', ':', '@', '$', '\\', ' ', '😀'];
const note = { kind: 'note', from: 'k7f2', relation: 'teammate', who: 'Bob', ref: null } as const;
const one = { address: 'p3d9', relation: 'teammate', who: 'Bob', ago: 0 } as const;
const speaker = { id: 'a', job: 'a' };
const said = {
  id: 'm',
  kind: 'note',
  from: speaker,
  byPerson: false,
  to: { id: 'b', job: 'b' },
  toPersonId: 'alice',
  open: false,
  seen: true,
  settled: true,
} as const;

/** What is timed: its name with the expressions it runs, the signs to make its texts of, and the run. */
const TIMED: [name: string, signs: string[], run: (text: string) => unknown][] = [
  ['withoutTags: TAG, and what nobody sees (tags.ts)', TAG, withoutTags],
  [
    'show of a notice and of a note',
    [...TAG, ...LABEL],
    (text) => [show({ ...note, kind: 'notice', text }), show({ ...note, text })],
  ],
  [
    'showPerson: YOUR and the signs of a name',
    ['y', 'o', '0', 'u', 'r', 's', '$', '5', ' ', '.', '-', "'", 'your', '\u200b', '"', 'é'],
    (name) => showPerson({ name, own: true, ref: null, asker: null, about: null }, 'Yes'),
  ],
  ['saysNothing', [' ', '\n', '\u200b', '\u2800', '\u0301', '\u00ad', 'x'], saysNothing],
  [
    'withoutTagsOf: the tags of a summary',
    ['<', '/', '\\', ' ', '\u200b', '\u0301', 'm', 'e', 's', 't', 'a', '<m', '<t', '<ta', '-', '_'],
    withoutTagsOf('message', 'before', 'talk', 'note', 'task', 'job'),
  ],
  [
    'agentLine: one line, cleaned until nothing changes',
    [...LABEL, '\n', '\t', '\u0007', '<'],
    (task) => agentLine({ ...one, state: 'working', repo: 'shop', branch: 'main', task }),
  ],
  [
    'overlapText: one line, QUOTES and PLAIN_NAME',
    [...LABEL, '"', '\u201c', '\u00ab', '\u2033', '\n', '/', '.', 'a'],
    (path) => overlapText({ repo: 'shop', path }, [{ ...one, branch: null, task: null }]),
  ],
  ['ADDRESS', ['a', 'k', '2', '.', '1', '0', '9'], (text) => ADDRESS.test(text)],
  ['searchWords: NAME, MARKS, accents', WORDS, searchWords],
  ['wordsAndNames: NAME, MARKS, HUMP', WORDS, wordsAndNames],
  ['pieceOf: STARTS, HUMP', WORDS, (text) => pieceOf(text, ['a', 'ab', text.slice(0, 20)])],
  [
    'jobName: a name of the first words, and who it poses as',
    ['a', 'person', 'one', 'brain', ' ', '-', '.', "'", '\u0301', '0', '\u0430', '\n', '<'],
    (text) => jobName(text, text),
  ],
  [
    'talkContent and jobContent: what a model reads of a text',
    ['<', '</', 'message', 'talk', 'note', ' ', '\u200b', '\u0007', '\u00ad', '>', '\n', 'x'],
    (text) => [
      talkContent({ jobs: new Map(), messages: 1, before: text }, [{ ...said, text }]),
      jobContent(text, [], [{ from: 'A job', text }]),
    ],
  ],
];

/** The slowest text of each row is under the bound. BUSY_TIMES=<file> keeps it, for a report. */
const timed =
  (size?: number, many?: number) =>
  (name: string, signs: string[], run: (text: string) => unknown) => {
    const [ms, text] = slowest(busyTexts(signs, size, many), run);
    const kept = process.env.BUSY_TIMES;
    if (kept) appendFileSync(kept, `${ms.toFixed(1).padStart(6)} ms  ${name}\n`);
    expect(ms, text).toBeLessThan(MOST_MS);
  };

describe('a text made to keep an expression busy', () => {
  it.each(TIMED)('%s', timed());
});

/** Half of the most characters an answer has (models/parse.ts). */
const ANSWER = 100_000;
const REFUSE = [
  '?',
  '.',
  '!',
  '\n',
  ' ',
  'i',
  "i'm ",
  'am ',
  'so ',
  'sorry',
  "can't ",
  'help',
  "'",
];
const LINKS = [
  ...['[', ']', '(', ')', 'T1', 'J1', '[1](T1)', '[T1]', '](T1)', 'T1](T1)', '(T1)', '(T1, T2)'],
  ...[' and ', ', ', '. ', ' ', 'ab'],
];
const AGAIN = ['Done. ', 'Done, ', 'done! ', 'Done.) ', 'Done: and ', '[Done](T1). ', 'Done](T1) '];
const TALKS = Array.from({ length: 999 }, (_, i) => `t${i}`);
/** What the model read: a number that stands for itself is looked up in it. */
const READ = Array.from(
  { length: 300 },
  (_, i) => `<talk n="T${1 + (i % 60)}" state="settled">The limit is ${i} retries</talk>`,
).join('\n');
const talk: Parameters<typeof talkWords>[0] = {
  title: 'Invoices are rounded once',
  detail: null,
  state: 'settled',
  messages: [],
  unanswered: [],
  question: null,
};
const job = { label: 'Invoices', title: 'Currency' };
const ANSWERS: typeof TIMED = [
  [
    'talkWords: REFUSAL, and a line of each text',
    [...REFUSE, ...LABEL],
    (text) => {
      const part = text.slice(0, ANSWER / 4);
      return talkWords({ ...talk, title: part, detail: part, question: part });
    },
  ],
  [
    'jobWords: what `now` says again, NUMBER, MORE, BEHIND, BARE and LINK',
    LINKS,
    (text) => jobWords({ ...job, now: text.slice(0, 250), summary: text }, null, TALKS, READ),
  ],
  [
    'jobWords: a `now` of one word, said again and again',
    AGAIN,
    (summary) => jobWords({ ...job, now: 'Done', summary }, null, TALKS, READ),
  ],
  [
    'briefWords: the same links, with jobs',
    LINKS,
    (text) => briefWords({ text }, TALKS, TALKS, READ),
  ],
];

describe('an answer made to keep the worker busy', () => {
  it.each(ANSWERS)('%s', timed(ANSWER, 40));

  it('reads each of its numbers once', () => {
    const numbers = Array.from({ length: 99_000 }, (_, i) => 1 + (i % 61));
    const unseen = Array.from({ length: 61 }, (_, i) => `p${i}`);
    const shown: Shown = new Map(
      unseen.map((_, i) => [
        i + 1,
        { id: `m${i}`, from: speaker, open: 1, unseen, settled: false },
      ]),
    );
    const said = { messages: numbers, unanswered: numbers, question: null };
    for (const state of ['approval', 'disagreement'] as const) {
      const run = () => stateOf({ asked: true, open: 61 }, { ...said, state }, shown);
      expect(fastest(run)).toBeLessThan(MOST_MS);
    }
  });
});
