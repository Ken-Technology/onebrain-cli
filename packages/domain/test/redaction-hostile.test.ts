import { describe, expect, it } from 'vitest';
import { coreOf, typedPassword } from '../../sdk/src/redaction/tool-output.ts';
import { redact } from '../src/redaction/index.ts';

// DEV-32571: GitHub's code scanning named expressions of the redaction code that a text can drive
// slow. Redaction reads all that an agent and a person say, in hooks that a client cuts off after
// 1.5 seconds and in the sender, which sends nothing else meanwhile. Each test here reads the text
// that was slow before the fix, with the time it took then on a busy machine. The limit is far from
// both: the old code needed many times as long, and the code now a few milliseconds, so a machine three
// times slower still meets it.
const LIMIT_MS = 2_000;

/** The milliseconds the faster of two readings took: the machine may be busy during one. */
function fastest(read: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let n = 0; n < 2 && best >= LIMIT_MS; n++) {
    const from = performance.now();
    read();
    best = Math.min(best, performance.now() - from);
  }
  return best;
}

const inOutput = (text: string) => redact(text, { toolOutput: true }).text;

describe('a text made to be read slowly is read in step with its length', () => {
  // statements.ts, TECH (js/redos): 44 dots took 78 seconds, and 6.7 times as long for every four more.
  it('a version of many dots, after a password name', () => {
    const text = `mit dem Passwort v0-${'.'.repeat(44)}#`;
    expect(fastest(() => inOutput(text))).toBeLessThan(LIMIT_MS);
    expect(inOutput(text)).toBe('mit dem Passwort [redacted:secret]');
  });

  it.each([
    'sha256',
    'x86_64',
    'v1.2.3',
    '1.2.3-beta.4',
    'sha256.sum_v2',
    'sha256_v2/part.1-x',
    'v0-a.-b',
    'v0-.._..',
    '3-teilig',
    'MAX_RETRIES_3',
    'v1.2.x-rc.1',
    '0-0000',
    'v3-a_b.c/d-e',
  ])('an algorithm, a version or a variable stays as before: %s', (name) => {
    expect(inOutput(`mit dem Passwort ${name}`)).toBe(`mit dem Passwort ${name}`);
  });

  it.each(['v0-ab#', 'v0-..#', 'md5-..', 'v0-..-..'])('and what is none goes: %s', (value) => {
    expect(inOutput(`mit dem Passwort ${value}`)).toBe('mit dem Passwort [redacted:secret]');
  });

  // statements.ts, coreOf, and tool-output.ts, typedPassword (js/polynomial-redos): 100,000 `!`
  // before a letter took 15 seconds, and a megabyte of values of 200 took 1.5 seconds, not 0.1.
  it('marks that end no value, before a letter', () => {
    const value = `${'!'.repeat(100_000)}a1`;
    expect(fastest(() => typedPassword(value))).toBeLessThan(LIMIT_MS);
    expect(fastest(() => coreOf(value))).toBeLessThan(LIMIT_MS);
    const text = `pw ${'!'.repeat(199)}a `.repeat(5_000);
    expect(fastest(() => inOutput(text))).toBeLessThan(LIMIT_MS);
    expect(inOutput(text)).toBe(text);
  });

  it.each([
    ['flag.**', 'flag'],
    ['x1!?)', 'x1'],
    ['a.b,c:', 'a.b,c'],
    ['**bold**', '**bold'],
    ['!!!a', '!!!a'],
    ['_.,:;!?)*', ''],
    ['a) ', 'a) '],
    ['a.\n', 'a.\n'],
    ['', ''],
  ])('what ends a sentence is taken off the end alone: %j', (value, core) => {
    expect(coreOf(value)).toBe(core);
  });

  it('a password with a mark at its end goes as before', () => {
    const typed = ['Abc1', 'xyz'].join('!'); // made up
    expect(inOutput(`admin password ${typed}.**`)).toBe('admin password [redacted:secret]');
    expect(inOutput(`mit dem Passwort ${typed}!`)).toBe('mit dem Passwort [redacted:secret]');
    expect(inOutput('password manager.')).toBe('password manager.');
  });

  // tool-output.ts, the row after a row (js/polynomial-redos, twice). The run of blanks that the
  // scanner named was read once, as the expression was sticky: a megabyte of tabs took 0.3 seconds,
  // and a loop reads it now (rowAfter). But the rows
  // under a table were read again for every table above them: 100 kB of these took 98 seconds
  // with outer bars and 37 without, four times as long for twice the text.
  it.each([
    ['with outer bars', '|pw|\n|-|\n'],
    ['without', 'a | pw\n- | -\n'],
  ])('tables one under the other, %s', (_name, table) => {
    const text = table.repeat(60_000 / table.length);
    expect(fastest(() => inOutput(text))).toBeLessThan(LIMIT_MS);
    expect(inOutput(text)).toBe(text);
  });

  it.each([' ', '\t'])('a run of %j under a table', (blank) => {
    const text = `|pw|\n|-|${blank.repeat(1_000_000)}`;
    expect(fastest(() => inOutput(text))).toBeLessThan(LIMIT_MS);
  });

  it('a row is masked under the columns of every table above it, as before', () => {
    const typed = (n: number) => [`Abc${n}`, 'xyz'].join('!'); // made up
    const mask = '[redacted:secret]';
    const two = (first: string, second: string, third: string) =>
      [
        '| Host | Password |',
        '|---|---|',
        `| web-1 | ${first} |`,
        '| Password | Host |',
        '|---|---|',
        `| ${second} | ${third} |`,
        '',
      ].join('\n');
    // The last row stands under `Password | Host` and, two rows up, under `Host | Password`.
    expect(inOutput(two(typed(1), typed(2), typed(3)))).toBe(two(mask, mask, mask));
    // After an empty line the first table is over.
    const apart = (first: string, second: string, third: string) =>
      two(first, second, third).replace('\n| Password | Host |', '\n\n| Password | Host |');
    expect(inOutput(apart(typed(1), typed(2), typed(3)))).toBe(apart(mask, mask, typed(3)));
    // A column of credentials above, one of passwords below: the pair's password goes.
    const pairs = (first: string, second: string, third: string) =>
      [
        '| Host | Creds |',
        '|---|---|',
        `| web-1 | root / ${first} |`,
        '| Password | Password |',
        '|---|---|',
        `| ${second} | admin / ${third} |`,
        '',
      ].join('\n');
    expect(inOutput(pairs(typed(1), typed(2), typed(3)))).toBe(pairs(mask, mask, mask));
    // And with no outer bars.
    const bare = (first: string, second: string, third: string) =>
      [
        'Host | Password',
        '--- | ---',
        `web-1 | ${first}`,
        'Password | Host',
        '--- | ---',
        `${second} | ${third}`,
        '',
      ].join('\n');
    expect(inOutput(bare(typed(1), typed(2), typed(3)))).toBe(bare(mask, mask, mask));
  });

  // tool-output.ts, SUDO_HERE, which code scanning did not name: it reads no expression that is put
  // together from parts. Given each of those as it runs, it named this one. `sudo -` with 100,000
  // `S` and a `1` took 39 seconds, four times as long for twice as many.
  it('a sudo option of many S that a digit ends', () => {
    const text = `sudo -${'S'.repeat(60_000)}1`;
    expect(fastest(() => inOutput(text))).toBeLessThan(LIMIT_MS);
    expect(inOutput(text)).toBe(text);
  });

  it.each([
    ["sudo -S apt update <<< '?'", true],
    ['sudo -kS true <<< ?', true],
    ['sudo -k -u root --stdin id <<< "?"', true],
    ['sudo -SS true <<< ?', true],
    ['sudo -ASk true <<< ?', true],
    ['sudo -k true <<< ?', false],
    ['sudo -Sk1 true <<< ?', false],
    ['sudo -ES-x true <<< ?', false],
  ])('a here-string after sudo -S goes as before: %s', (command, isMasked) => {
    const typed = ['Abc1', 'xyz'].join('!'); // made up
    const said = command.replace('?', typed);
    expect(inOutput(said)).toBe(isMasked ? command.replace('?', '[redacted:secret]') : said);
  });
});
