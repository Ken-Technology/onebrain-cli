import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// DEV-32571. A text under INLINE_MAX (async.ts) is masked on the calling thread, so the time of one line is
// the time the API answers nobody. Seven tool-output rules read a run of blanks again from each of
// its places: `password for` and 8,000 blanks took six seconds, and 40,000 would have taken
// minutes. Every value here is built at run time, so no whole secret sits in this file.

const LONG = 40_000;
/** The best of three, in ms: a busy machine makes one reading late, a slow rule makes all late. */
function took(text: string): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3 && best >= 500; i++) {
    const started = performance.now();
    redact(text, { toolOutput: true });
    best = Math.min(best, performance.now() - started);
  }
  return best;
}
/** Under half a second, shorter runs first: a slow rule fails there in seconds, not in minutes. */
function quick(text: (run: number) => string) {
  for (const run of [LONG / 10, LONG / 3, LONG]) {
    expect(took(text(run)), `a run of ${Math.round(run)}`).toBeLessThan(500);
  }
}
/** One record of a session, as the hook sends it: a line break in the text is `\n` in two letters. */
const record = (content: string) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content } });

const NAMES = ['password', 'passwd', 'passphrase', 'pw', 'pwd', 'Passwort', 'contraseña', 'senha'];
/** What starts each of the other rules that read a run again from each of its places. */
const STARTS = [
  'login',
  'log in with',
  'creds are',
  'expect "password:"',
  'redis-cli AUTH',
  'db.example.test:5432:app:root:x',
  '| a | password |\n|---|---|',
];

describe('a long run of blanks is read once', () => {
  it.each(NAMES)('after `%s for`, `of` and `to`', (name) => {
    for (const word of ['for', 'of', 'to']) {
      for (const blank of [' ', '\t']) {
        quick((run) => `the ${name} ${word}${blank.repeat(run)}x`);
      }
    }
  });

  it.each(NAMES)('and so are line breaks and tabs in a JSON record after `%s for`', (name) => {
    for (const blank of ['\n', '\t', ' ']) {
      quick((run) => record(`the ${name} for${blank.repeat(run)}x`));
    }
  });

  it.each(STARTS)('after `%s`', (start) => {
    for (const blank of [' ', '\t', '\n']) {
      quick((run) => `${start}${blank.repeat(run)}x AUTH h:5432:db:`);
      quick((run) => record(`${start}${blank.repeat(run)}x AUTH h:5432:db:`));
    }
  });
});

describe('a value beside a run of blanks is still masked', () => {
  const value = ['x7Kq', '2Rt9', 'Lm4W'].join('');
  const wide = ' '.repeat(30);
  const tabs = '\t'.repeat(30);
  it.each([
    ['a few words between, with aligned blanks', `password for${' '.repeat(20)}root is ${value}`],
    ['a wide gap before the verb', `password for root${wide}is ${value}`],
    ['a short name', `the pw for root${wide}was ${value}`],
    ['a login pair far from its colon', `login${wide}:${wide}admin:${value}`],
    ['a login pair with no colon', `log in with${wide}admin / ${value}`],
    ['expect, then send after tabs', `expect "password:"${tabs}send "${value}\\r"`],
    ['expect, then send after a semicolon', `expect "password:"${wide};${wide}send "${value}\\r"`],
    ['AUTH after tabs', `x${tabs}AUTH ${value}`],
    ['AUTH far into its line', `x\n${wide}${tabs}${wide}AUTH ${value}`],
    ['a .pgpass line after tabs', `x${tabs}${wide}db.example.test:5432:app:root:${value}`],
    ['a table row after tabs', `| user | password |\n|---|---|${tabs}| root | ${value} |`],
    [
      'a table row after blanks',
      `| user | password |\n|---|---|${wide}\n${wide}| root | ${value} |`,
    ],
  ])('%s', (_what, text) => {
    const masked = redact(text, { toolOutput: true });
    expect(masked.text).not.toContain(value);
    expect(masked.text).toContain('[redacted:');
  });
});
