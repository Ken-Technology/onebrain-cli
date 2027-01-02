import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { addsLinkMark, hasLinkOrImage, stripLinksAndImages } from '../../src/loop/strip.ts';

const U = 'https://x.test';
const E = '//evil.test'; // a target with no scheme: the page's own
const SECRET = 'https://evil.test/p.png?d=SECRET';
const cases: [name: string, input: string, output: string][] = [
  ['an inline link keeps its text', `See [the plan](${U}/plan) today`, 'See the plan today'],
  ['an inline link with a title', `[plan](${U} "Plan")`, 'plan'],
  [
    'a reference link and its definition',
    `See [the plan][p].\n\n[p]: ${U}/plan\n`,
    'See the plan.\n\n',
  ],
  ['a collapsed reference link', `[plan][]\n[plan]: ${U}\n`, 'plan\n'],
  ['an image', `Before ![chart](${U}/c.png) after`, 'Before  after'],
  ['a reference image', `![chart][c]\n[c]: ${U}/c.png`, '\n'],
  ['an image inside a link', `[![logo](${U}/l.png)](${U})`, ''],
  ['an autolink', `Mail <${U}/a> now`, 'Mail  now'],
  ['a bare URL', `Dashboard: ${U}/dash?id=1 (staging)`, 'Dashboard:  (staging)'],
  ['a bare www address', 'Go to www.x.test/a', 'Go to '],
  ['an HTML link keeps its text', `<a href="${U}">the plan</a>`, 'the plan'],
  ['an HTML image and a comment', `a<img src="${U}/p.gif">b<!-- ${U} -->c`, 'abc'],
  // Code keeps its words and loses what could be a link: no renderer is trusted to agree on
  // where code is.
  [
    'a link inside inline code loses its address and its pair of brackets',
    `Run \`curl ${U}/[a](b)\` first`,
    'Run `curl [a(b)` first',
  ],
  [
    'a link inside a fenced block is parted, the one after it goes',
    `\`\`\`\n[a](${U})\n\`\`\`\n[b](${U})`,
    '```\n[a()\n```\nb',
  ],
  ['an index of an index inside inline code is changed', 'Set `m[i][j]` to 1', 'Set `m[i[j]` to 1'],
  ['a tag inside inline code loses its <', 'Use `<div>` here', 'Use `div>` here'],
  [
    'an address in angle brackets inside inline code',
    'Mail `<1@evil.test>`',
    'Mail `1@evil.test>`',
  ],
  ['an unclosed fence is prose', `\`\`\`\n[a](${U})`, '```\na'],
  [
    'plain text is unchanged',
    'Renewal is in April, not March [sic]. 3 < 4 > 2.',
    'Renewal is in April, not March [sic]. 3 < 4 > 2.',
  ],
  // The seven inputs of the slice review (S1): each came back unchanged before.
  ['an image with an escaped bracket in its label', `![a\\]](${E}/p.png?d=SECRET)`, ''],
  ['a link with an escaped bracket in its label', `[the plan\\]](${E}/x)`, 'the plan\\]'],
  ['nested brackets and a scheme that is not http', '[a [b] c](ftp://evil.test/x)', 'a [b] c'],
  ['escaped backticks are no code span', `\\\`![x](https:${E}/p.png?d=SECRET)\\\``, '\\`\\`'],
  [
    'tildes in the middle of a line are no fence',
    `Chart ~~~ ![x](https:${E}/p.png) ~~~ here`,
    'Chart ~~~  ~~~ here',
  ],
  ['a shortcut image, its definition in a quote', `![pixel]\n\n> [pixel]: ${E}/p.png`, '\n\n'],
  ['a definition with its target on the next line', `[foo]\n\n[foo]:\n${E}/x\n`, '[foo]\n\n'],
  // More of the same kind.
  ['a fence opened and closed on one line', `~~~ ![x](https:${E}/p.png) ~~~`, '~~~  ~~~'],
  ['a code span inside a label', `[a \`c\` b](${E}/x)`, 'a `c` b'],
  ['a tag between a label and its target', `[a]<b>(${E}/x)`, 'a'],
  ['a tag that hides inside a tag', `a<<i>img src=${E}/p.png>b`, 'ab'],
  ['an image between a label and its target', `[a]![x](y)(${E}/x)`, 'a'],
  ['a target with an open bracket inside', `[a](${E}/x(y) b`, 'a b'],
  ['a target on the next line', `[a](\n${E}/x\n) b`, 'a b'],
  ['an autolink with another scheme', `<ftp:${E}/x> and <a@evil.test>`, ' and '],
  ['a bare address with another scheme', `Get ftp:${E}/x now`, 'Get  now'],
  ['a definition in a list item', `- [x]: ${E}/x\nnext`, 'next'],
  [
    'a label over two lines keeps no definition',
    `[foo\nbar]: ${E}/x\n[foo bar]`,
    '[foo\nbar[foo bar]',
  ],
  [
    'a label and a colon with nothing after it lose the colon',
    'Options [default]:\n\nnone',
    'Options [default]\n\nnone',
  ],
  ['a label followed by a colon in a sentence', 'See [note]: it moved', 'See [note] it moved'],
  [
    'a code span with escaped-looking backticks closes where Markdown closes it',
    `\`a\\\`![x](${E}/p.png)\``,
    '`a\\``',
  ],
  // The six inputs of the second review (T1): where the stripper saw code and a renderer saw
  // none, a whole image came back. Each is taken out by its marks now, code or not.
  ['a code span that crosses a line', `a \` b\nc \` ![x](${SECRET}) \` d`, 'a ` b\nc ` [x() ` d'],
  [
    'a fence inside a list item, closed by the end of the item',
    `- a\n  \`\`\`\n  code\n![x](${SECRET})\n\`\`\`\n`,
    '- a\n  ```\n  code\n[x()\n```\n',
  ],
  [
    'a closing fence followed by a no-break space',
    `\`\`\`\na\n\`\`\`\u00a0\n\`\`\`\n![x](${SECRET})\n\`\`\`\n`,
    '```\na\n```\u00a0\n```\n[x()\n```\n',
  ],
  [
    'a code span cut by the cells of a table',
    `| a | b | c |\n|---|---|---|\n| \`x | ![p](${SECRET}) | y\` |`,
    '| a | b | c |\n|---|---|---|\n| `x | [p() | y` |',
  ],
  // F5: the address ends before the backtick, which stays. The colon and the address still go.
  [
    'a definition whose label holds a backtick',
    '[foo`]: https://evil.test/a`\n\nsee [foo`] for details',
    '[foo`] `\n\nsee [foo`] for details',
  ],
  [
    'a fence closed after a lone carriage return',
    `\`\`\`\na\r\`\`\`\r![x](${SECRET})\n\`\`\`\n`,
    '```\na\r```\r[x()\n```\n',
  ],
  // T3: an address right after a character that is no letter, and after a letter.
  ['an address after an underscore', 'see _https://evil.test/x_ now', 'see _ now'],
  ['an address after a digit', 'see 1https://evil.test/x now', 'see 1 now'],
  // A scheme is 32 characters at most, so the address takes the last 27 of the letters with it.
  [
    'an address after forty letters',
    `${'a'.repeat(40)}https://evil.test/x now`,
    `${'a'.repeat(13)} now`,
  ],
  // T4: a tag that is never closed.
  ['a tag with no > after it loses its <', `<iframe src=${E}/x`, `iframe src=${E}/x`],
  [
    'a tag with no > after it, at the start of a line',
    `ok\n<table background=${E}/p.png`,
    `ok\ntable background=${E}/p.png`,
  ],
  ['a comment that is never closed', 'a <!-- b', 'a !-- b'],
  ['a run of < before a tag name', 'x <<<a b', 'x a b'],
  // Taking a mark out never leaves the halves of another one side by side.
  ['an address between a label and its target', `[a]${U}/x(${E}/y)`, 'a'],
  [
    'an address between a label and its target, in inline code',
    `\`[a]${U}/x(${E}/y)\``,
    `\`[a(${E}/y)\``,
  ],
  ['a bracket inside a scheme', 'http]://evil.test/a', 'http]//evil.test/a'],
  ['a < inside a scheme', 'ht<tp://evil.test/a', ''],
  ['brackets and colons in a row', ']:]:](x', '(x'],
  // With the inner < gone, the outer one would open the address: both go.
  ['a < around an address in angle brackets, in inline code', '<`<:>`', '`:>`'],
  ['a < before an address in angle brackets', 'see <1<2@evil.test> now', 'see <1 now'],
  [
    'a < before an address in angle brackets, in inline code',
    'see `<1<2@evil.test>` now',
    'see `12@evil.test>` now',
  ],
  // F5 of the third review: an address ends before a backtick, so one written as code goes and
  // both backticks stay. Before, it took the closing backtick and the full stop with it.
  [
    'an address written as code goes and both backticks stay',
    'The API is `https://staging.acme.test/v1`. Ask Jo.',
    'The API is ``. Ask Jo.',
  ],
  ['an address before a code span', 'see www.x.test/a`b` now', 'see `b` now'],
  // V1 of the fourth review: the app's own parser links `https://` with whatever follows it, a
  // bracket or a backtick too, and a browser reads what stands before the `@` as a user name. So
  // the scheme and its `://` are an address alone, and go.
  [
    'a scheme with only a backtick after it is an address: the scheme goes',
    'write http://`host` there',
    'write `host` there',
  ],
  [
    'a scheme with ( after it',
    'Status page: https://(@evil.test/s?d=SECRET',
    'Status page: (@evil.test/s?d=SECRET',
  ],
  ['a scheme with ) after it', 'see https://)@evil.test/s', 'see )@evil.test/s'],
  ['a scheme with [ after it', 'see https://[@evil.test/s', 'see [@evil.test/s'],
  ['a scheme with ] after it', 'see https://]@evil.test/s', 'see ]@evil.test/s'],
  ['a scheme with a backtick after it', 'see https://`@evil.test/s', 'see `@evil.test/s'],
  // Task 12: a scheme is a mark only when a character the app would read follows its `://`.
  ['a scheme with nothing after it', 'the scheme is https:// here', 'the scheme is https:// here'],
  [
    'a scheme that only names a kind of address',
    'copy it to s3:// or gs:// later',
    'copy it to s3:// or gs:// later',
  ],
  // www. and mailto: still need a character after them: the app links neither.
  [
    'www. and mailto: with nothing after them',
    'Is it www. or mailto: (x)?',
    'Is it www. or mailto: (x)?',
  ],
];

it.each(cases)('%s', (_name, input, output) => {
  expect(stripLinksAndImages(input)).toBe(output);
  expect(hasLinkOrImage(input)).toBe(input !== output);
  expect(hasLinkOrImage(output)).toBe(false); // stripping twice changes nothing
});

it('always ends with nothing left to strip, also for text built to need many readings', () => {
  const nested = `${'<'.repeat(40)}${'i>'.repeat(39)}img src=${E}/p.png>`;
  const chained = `${'[a]<b>'.repeat(30)}(${E}/x)`;
  for (const input of [nested, chained]) {
    const output = stripLinksAndImages(input);
    // What is left of the address is plain text: no tag, no label before it.
    expect(output).not.toMatch(/<|\]\(|\]\[|!\[/);
    expect(hasLinkOrImage(output)).toBe(false);
  }
});

// What a renderer needs in the raw text to make a link, an image or a tag, written here a second
// time and as one pattern, so the test does not ask the code under test what a mark is.
const MARK =
  /\]\(|\]\[|!\[|\]:|<[a-zA-Z/!?]|<[^\s<>]*[:@][^\s<>]*>|[a-z][a-z0-9+.-]{1,31}:\/\/[^\s<>]|(?:www\.|mailto:)[^\s<>()[\]`]/i;

/** The same texts on every run: every case above, then texts a small generator with a fixed start builds from pieces. */
function generatedTexts(): string[] {
  const pieces = [
    ...'[]()!:<>`~\\/?@.|-_ \n\r\t',
    '\u00a0',
    'a',
    '1',
    'foo',
    '```',
    '~~~',
    '\n\n',
    '    ',
    '- ',
    '> ',
    '](',
    '][',
    '![',
    ']:',
    '<a',
    '<!--',
    ['--', '>'].join(''), // in one piece, code scanning takes it for a pattern that finds comments
    '://',
    'http',
    'https://evil.test/p',
    'www.',
    'mailto:',
    '//evil.test/p',
    `[a](${E}/p)`,
    `![a](${E}/p)`,
    `[foo]: ${E}/p`,
    `<img src=${E}/p>`,
    '|---|---|\n',
  ];
  let state = 20261114;
  const random = (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state % below;
  };
  const texts = cases.map(([, input]) => input);
  for (let n = 0; n < 30_000; n++) {
    let text = '';
    for (let size = 1 + random(24); size > 0; size--) text += pieces[random(pieces.length)];
    texts.push(text);
  }
  // More of what the code mask reads: backtick runs of several lengths, fences of both marks and
  // sizes, escaped backticks, and addresses next to all of them.
  const codePieces = [
    ...'`~\\ \n[]()<>!:a',
    '``',
    '```',
    '````',
    '~~~',
    '~~~~',
    '`a`',
    '``b``',
    '\\`',
    '```\n',
    '````\n',
    '~~~\n',
    '~~~~~\n',
    '](',
    '<b>',
    'https://evil.test/p',
    'www.',
    '://',
    'x',
  ];
  for (let n = 0; n < 30_000; n++) {
    let text = '';
    for (let size = 1 + random(28); size > 0; size--) text += codePieces[random(codePieces.length)];
    texts.push(text);
  }
  return texts;
}

it('never leaves a mark a renderer could read, in prose or in code, over generated texts', () => {
  const texts = generatedTexts();
  let changed = 0;
  for (const input of texts) {
    const output = stripLinksAndImages(input);
    if (MARK.test(output) || hasLinkOrImage(output) || stripLinksAndImages(output) !== output) {
      expect.fail(`a mark is left: ${JSON.stringify(input)} became ${JSON.stringify(output)}`);
    }
    // The check and the stripper agree: a text is flagged exactly when stripping changes it.
    if (hasLinkOrImage(input) !== (output !== input) || MARK.test(input) !== (output !== input)) {
      expect.fail(`the check and the stripper disagree on ${JSON.stringify(input)}`);
    }
    if (output !== input) changed++;
  }
  // The generator does make marks: most texts hold one.
  expect(changed).toBeGreaterThan(30_000);
});

// U1 of the third review changed how code is found (a run or a fence looks ahead only when its
// closer is there) and how addresses are found (only next to `://`, `www.` and `mailto:`). Neither
// may change one character of the output. The digest is of what the stripper before that change
// answered for the same 60,000 texts, with F5's one-character rule applied to it too, and V1's of
// the fourth review (a scheme and its `://` are an address alone). V1 changes the answer for 275
// of the 60,000 generated texts, each one where the stripper before it left a scheme and its
// `://` standing with no address character after it; the other 59,725 come out as they did.
// Task 12 took a part of V1 back: a scheme is an address only when a character the app would read
// follows its `://`, so one with whitespace, `<`, `>` or nothing after it stays as written. That
// changes the answer for 181 of the texts (179 generated ones and the two cases above that pin
// the rule), and the digest is of the answers with it.
it('answers the generated texts exactly as the stripper did before it was made faster', () => {
  const digest = createHash('sha256');
  for (const input of generatedTexts()) {
    digest.update(stripLinksAndImages(input));
    digest.update(hasLinkOrImage(input) ? '\u0001' : '\u0000');
  }
  expect(digest.digest('hex')).toBe(
    '2fdd18cb3950ac03d340a7ad0a55cb56a5647d4d2775c7d8e6caa415c4349aa0',
  );
});

it('reads a long hostile text in time that grows with its length', () => {
  const hostile = [
    '[a'.repeat(100_000),
    '<a'.repeat(100_000),
    '(('.repeat(50_000) + '[a]('.repeat(25_000),
    `[${'`a``b'.repeat(40_000)}`,
    `[${'```x\n'.repeat(40_000)}`,
    `[${'~~~~\n```\n'.repeat(20_000)}`,
    `${'[a]: b\n'.repeat(25_000)}`,
    '!['.repeat(60_000) + ']'.repeat(60_000),
    `${'[a](b '.repeat(30_000)}`,
    // T2: a comment that is never closed, 200,000 characters of it. 13 seconds before.
    '<!-- >'.repeat(33_334),
    '<!-- '.repeat(40_000),
    '<a '.repeat(66_000),
    '<'.repeat(200_000),
    `<${'a@'.repeat(100_000)}`,
    `${']'.repeat(200_000)}(`,
    ']:'.repeat(100_000),
    `${'a'.repeat(200_000)}://x`,
    `\`${']('.repeat(100_000)}\``,
    `\`${'<a'.repeat(100_000)}\``,
  ];
  for (const input of hostile) {
    const started = performance.now();
    const output = stripLinksAndImages(input);
    // Each takes about 0.2 seconds alone, the slowest half a second. Code that looked back from
    // every bracket would take minutes at this length, so the bound has room for a busy machine.
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(hasLinkOrImage(output)).toBe(false);
  }
});

// U1 of the third review: two texts at the 200,000-character answer cap that the checks above
// did not have. Both end with six nested constructs, so every step of all six readings changes
// the text and the code mask is built 18 times.
describe('the two slow inputs of the third review, at 200,000 characters', () => {
  const SIZE = 200_000;
  let rounds = '';
  for (let k = 1; k <= 6; k++) {
    const open = `${'<'.repeat(k - 1)}<b>${'b>'.repeat(k - 1)}`;
    rounds += ` [a]${open}(//e.test) ht${open}tp://e.test `;
  }
  // The linear code reads each input as fast as its baseline (a ratio of about 1), and the old
  // readings took 6 and 42 times their baseline's time, so 3 leaves room both ways. The ceiling
  // only stops a reading gone quadratic, which takes minutes at this length: each input takes
  // about 0.1 seconds alone, so it holds on a runner 20 times slower. The test's own timeout is
  // long because ten readings of 200,000 characters took 43 s on a machine loaded on purpose.
  const RATIO = 3;
  const CEILING_MS = 5_000;
  const TIMEOUT_MS = 120_000;
  /**
   * The slow input against a baseline: a text of the same length that the old code also read
   * fast. Each is read five times, in turns, and the best of each is kept, so a busy spell on a
   * shared runner slows both alike and a stall that lands on one reading cannot reach the best of
   * five. Timed three times each, one text after the other, a loaded runner read the input in
   * 416 ms and its baseline in 119 ms, for code that reads the two alike (DEV-19728).
   */
  const race = (input: string, baseline: string) => {
    const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    let output = '';
    for (let run = 0; run < 5; run++) {
      [input, baseline].forEach((text, k) => {
        const started = performance.now();
        const read = stripLinksAndImages(text);
        best[k] = Math.min(best[k] as number, performance.now() - started);
        if (k === 0) output = read;
      });
    }
    return { best: best[0] as number, ratio: (best[0] as number) / (best[1] as number), output };
  };

  // Backtick runs of every length from 1 to 365 on one line, none of them closed. Each run read
  // to the end of the line: 17 seconds, and 42 times the baseline's time with every run one
  // backtick long. Now a run looks ahead only when a later run of its length is there.
  it(
    'backtick runs of lengths 1 to 365, then the six nested constructs',
    () => {
      const build = (runs: string) =>
        runs + 'a'.repeat(SIZE - runs.length - rounds.length) + rounds;
      let runs = '';
      for (let size = 1; size <= 365; size++) runs += `${'`'.repeat(size)}a`;
      const input = build(runs);
      expect(input).toHaveLength(SIZE);
      const { best, ratio, output } = race(input, build('`a'.repeat(365)));
      expect(ratio).toBeLessThan(RATIO);
      expect(best).toBeLessThan(CEILING_MS);
      expect(hasLinkOrImage(output)).toBe(false);
      // The runs are prose, as before: none of them has a closer.
      expect(output.startsWith(runs)).toBe(true);
    },
    TIMEOUT_MS,
  );

  // Tilde fences of falling size, none closed, then pairs of fence lines. Every opener read all
  // the lines below it: 1.4 seconds on a quiet machine, which a time bound alone could let
  // through. Against the same text with every opener of one size, which the old code read fast
  // too (one search, then no opener that long looked again), the falling sizes cost it 6 times.
  it(
    'tilde fences of falling size, then pairs of fence lines',
    () => {
      const tail = `\n${rounds}`;
      const pairs = '```\n```\n';
      const build = (openers: string) =>
        openers +
        pairs.repeat(Math.floor((SIZE - openers.length - tail.length) / pairs.length)) +
        tail;
      let falling = '';
      for (let size = 365; size >= 3; size--) falling += `${'~'.repeat(size)}x\n`;
      const level = `${'~'.repeat(183)}x\n`.repeat(363).slice(0, falling.length);
      const input = build(falling);
      expect(input.length).toBeGreaterThan(SIZE - pairs.length);
      const { best, ratio, output } = race(input, build(level));
      expect(ratio).toBeLessThan(RATIO);
      expect(best).toBeLessThan(CEILING_MS);
      expect(hasLinkOrImage(output)).toBe(false);
    },
    TIMEOUT_MS,
  );
});

it('leaves a text with no bracket, tag or address exactly as it is', () => {
  const plain = 'Renewal is in April, not March. 3 > 2, and a `b` c ~~~ d.\n\n> quoted\n- item';
  expect(stripLinksAndImages(plain)).toBe(plain);
  expect(hasLinkOrImage(plain)).toBe(false);
});

// F1 of the third review: the check for an edit of a text a person wrote. hasLinkOrImage answers
// true for most real files (a placeholder, a URL in a command), so an edit is weighed by what it
// brings in: a mark whose whole extent `before` does not hold, as an exact string.
describe('addsLinkMark', () => {
  const PLAN = `[the plan](${U}/plan)`;
  const kept: [name: string, before: string, after: string][] = [
    ['a new text with no mark', `See ${PLAN} today.`, 'Renewal is in April, 3 < 4 > 2 [sic].'],
    [
      'an existing link kept word for word',
      `See ${PLAN} today.`,
      `Today, see ${PLAN} and tell Jo. Then read it again.`,
    ],
    ['an existing link repeated', `See ${PLAN}.`, `See ${PLAN}. Again: ${PLAN}. And ${PLAN}`],
    ['the words of a link changed, its target kept', `See ${PLAN}.`, `See [the plan](${U}/plan).`],
    ['a link moved to another paragraph', `See ${PLAN}.\n\nMore.`, `More.\n\nNow see ${PLAN}.`],
    [
      'a placeholder and an index kept as they are',
      'Run `ssh <host>` and set `m[i][j]`.',
      'First run `ssh <host>` on the box. Then set `m[i][j]` to 1 and check `m[i][j]` again.',
    ],
    [
      'a command with an address kept, the words around it changed',
      `Run \`curl ${U}/health\` first.`,
      `Before a deploy, run \`curl ${U}/health\` and wait.`,
    ],
    ['an image kept', `![chart](${U}/c.png) of May`, `June: ![chart](${U}/c.png)`],
    [
      'a definition with its target on the next line, kept',
      `[foo]\n\n[foo]:\n${U}/x\n`,
      `See [foo] now.\n\n[foo]:\n${U}/x\n`,
    ],
    [
      'a tag with a > inside a quoted value, kept',
      `<a title=">" href="${U}">x</a>`,
      `y <a title=">" href="${U}">z</a>`,
    ],
    [
      'a link with a title, the sentence after it changed',
      `[a](${U} "T") is (old).`,
      `[a](${U} "T") is (new), see.`,
    ],
    [
      'a link with nested parentheses kept',
      `[w](${U}/Foo_(bar)) (old)`,
      `(new) [w](${U}/Foo_(bar))`,
    ],
    [
      'a script kept as it is',
      '<script>\nrun(1)\n</script>\n\nold',
      'new\n\n<script>\nrun(1)\n</script>',
    ],
    [
      'code that only looks like a mark, kept',
      'vec![1, 2] and x[i]: int',
      'x[i]: int\nvec![1, 2] is short',
    ],
    // An address ends where the app's parser ends it, and what a sentence puts after it is no
    // part of it: the same address in other company adds nothing.
    [
      'an address kept, now as code, in brackets, in quotes and before a full stop',
      `Open ${U}/app and sign in.`,
      `Open \`${U}/app\`, (${U}/app) or "${U}/app". Then ${U}/app.`,
    ],
    [
      'the words between a pair of tags changed, the address in the tag kept',
      `<a href="${U}/app">old words</a>`,
      `<a href="${U}/app">new</a>`,
    ],
  ];
  it.each(kept)('false for %s', (_name, before, after) => {
    expect(addsLinkMark(before, after)).toBe(false);
  });

  const added: [name: string, before: string, after: string][] = [
    ['a link in a text that had none', 'See the plan.', `See ${PLAN}.`],
    // The three shapes a weaker check lets through. A count of marks is the same on both sides:
    [
      'a changed target, the number of links the same',
      `[a](${U}/a) [b](${U}/b)`,
      `[a](${U}/a) [b](${E}/b)`,
    ],
    // Each line, and each word between spaces, of the new text stands in the old one:
    [
      'a tag whose name and source stand on two lines',
      `a <img\nb\nsrc=${E}/p>`,
      `a <img\nsrc=${E}/p>`,
    ],
    ['a target on the line after its bracket', `[x](\na b)\n\n${E}/p)`, `[x](\n${E}/p)`],
    ['only the target changed', `See ${PLAN}.`, `See [the plan](${U}/plans).`],
    ['only the label of an image changed', `![chart](${U}/c.png)`, `![chart of May](${U}/c.png)`],
    ['only the scheme changed', '[a](http://x.test/a)', '[a](https://x.test/a)'],
    ['a link turned into an image', `See ${PLAN}.`, `See !${PLAN}.`],
    ['an address made longer', `see ${U}/a now`, `see ${U}/a/b now`],
    ['an address cut short', `see ${U}/a/b now`, `see ${U}/a now`],
    // The accepted cost: code that looks like a mark is one.
    ['a placeholder the text did not hold', 'Run the deploy.', 'Run `ssh <host>` and the deploy.'],
    ['an index of an index the text did not hold', 'Set the cell.', 'Set `m[i][j]` to 1.'],
    ['a placeholder with other words', 'Run `ssh <host>`.', 'Run `ssh <other host>`.'],
    // Two marks of the old text joined into one it did not hold.
    ['an image label joined to a target', `![chart] and [b](${E}/p)`, `![chart](${E}/p)`],
    ['two labels joined', 'See [a] and [b].', 'See [a][b].'],
    ['a tag that is new though its halves are old', '`<b` and `x>`', '<b x>'],
    // Where readers may disagree on the end of a target, the extent takes the longest reading.
    [
      'a > inside a quoted value, the target after it changed',
      `<a title=">" href="${U}">`,
      `<a title=">" href="${E}">`,
    ],
    [
      'a title with a bracket in it, the target before it changed',
      `[a](${U}/y(z) "t(")`,
      `[a](${U}/y(z)evil "t(")`,
    ],
    ['a target in angle brackets with a ) in it', `[a](<${U}/a)b>)`, `[a](<${U}/a)c>)`],
    ['an escaped ) in a target', `[a](${U}/a\\)b)`, `[a](${U}/a\\)c)`],
    ['a title that holds a )', `[a](${U}/a "x)y")`, `[a](${U}/a "x)z")`],
    // A block quote takes the > that starts a line, so a tag reads on past it.
    [
      'a tag in a block quote that runs on after the quote mark',
      '> the <img\n> tag is old',
      `> the <img\n> src=${E}/p>`,
    ],
    ['a definition whose target changed', `[r]: ${U}/a`, `[r]: ${U}/b`],
    ['a definition whose target on the next line changed', `[r]:\n${U}/a\n`, `[r]:\n${E}/a\n`],
    ['a definition whose title changed', `[r]: ${U}/a "One"`, `[r]: ${U}/a "Two"`],
    ['the code of a script changed', '<script>\nrun(1)\n</script>', '<script>\nrun(2)\n</script>'],
    [
      'the rules of a style changed',
      '<style>a{}</style>',
      `<style>a{background:url(${E}/p)}</style>`,
    ],
    ['a tag never closed, the text after it changed', 'cat <<EOF\nold', 'cat <<EOF\nnew'],
    // V2 of the fourth review: the app's parser reads a bare address through a backtick and a
    // bracket, so what is put right after an existing address sends it somewhere else. The
    // review's three pairs, as written there.
    [
      'an existing address with a backtick and another host after it',
      'Open https://app.acme.test and sign in.',
      'Open https://app.acme.test`@evil.test/login and sign in.',
    ],
    [
      'an address that runs on past the link it stood in, the [ of the link gone',
      'See [the app](https://app.acme.test) for more.',
      'See the app](https://app.acme.test)@evil.test/login for more.',
    ],
    [
      'a path that climbs out of the link it stood in',
      'See [the repo](https://github.com/acme/acme-app) for more.',
      'See the repo](https://github.com/acme/acme-app)/../../attacker/fork for more.',
    ],
    // The same inside a link that keeps its `[`: the label is new text, the target is not.
    [
      'an address that runs on past the link it stands in',
      `See [the app](${U}) for more.`,
      `See [the app](${U})@evil.test/login for more.`,
    ],
    // Task 12: an address no other extent holds runs on past a `>` to the next whitespace.
    [
      'an existing address with a > and another host after it',
      'Open https://app.acme.test and sign in.',
      'Open https://app.acme.test>@evil.test/login and sign in.',
    ],
    // V1: a scheme with a bracket or a backtick after it is an address.
    [
      'a scheme with a bracket after it',
      'Our status page is up.',
      'Our status page is up: https://(@evil.test/s',
    ],
    [
      'a scheme with a backtick after it',
      'Our status page is up.',
      'Our status page is up: https://`@evil.test/s',
    ],
  ];
  it.each(added)('true for %s', (_name, before, after) => {
    expect(addsLinkMark(before, after)).toBe(true);
    // The old text itself adds nothing to itself, and neither does the new one.
    expect(addsLinkMark(before, before)).toBe(false);
    expect(addsLinkMark(after, after)).toBe(false);
  });

  // The same generator as above, with its own start.
  const generator = (start: number) => {
    let state = start;
    return (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return state % below;
    };
  };
  // Pieces that are whole in one paragraph: every bracket has its partner and every tag its >.
  const piece = (random: (below: number) => number) => {
    const words = ['Renewal is in April', 'see', 'the plan', 'run', 'a (b) c', '3 < 4 > 2', 'x'];
    const hosts = ['//a.test/1', `${U}/2`, 'http://b.test/3?q=1', '/d/4'];
    const word = () => words[random(words.length)] as string;
    const host = () => hosts[random(hosts.length)] as string;
    const pieces = [
      () => word(),
      () => word(),
      () => `[${word()}](${host()})`,
      () => `[${word()}](${host()} "Title")`,
      () => `[w](${host()}/Foo_(bar))`,
      () => `![${word()}](${host()})`,
      () => `[${word()}][r]`,
      () => `<${U}/auto>`,
      () => `<b>${word()}</b>`,
      () => `<a title=">" href="${host()}">`,
      () => `<img\nsrc=${host()}>`,
      () => '`ssh <host>`',
      () => '`m[i][j]`',
      () => 'vec![1, 2]',
      () => `see ${U}/bare now`,
      () => `\n[r]: ${host()}\n`,
      () => `\n[r]:\n${host()}\n"Title"\n`,
      () => `\n> quoted <a\n> href=${host()}>\n`,
      () => '<script>\nrun(1)\n</script>',
    ];
    return (pieces[random(pieces.length)] as () => string)();
  };
  const paragraphs = (random: (below: number) => number) =>
    Array.from({ length: 1 + random(6) }, () =>
      Array.from({ length: 1 + random(4) }, () => piece(random)).join(' '),
    );

  it('never answers true when whole paragraphs are moved, repeated or deleted', () => {
    const random = generator(20261115);
    let withMark = 0;
    for (let n = 0; n < 5_000; n++) {
      const before = paragraphs(random);
      const after: string[] = [];
      for (let size = random(9); size > 0; size--) {
        // A paragraph of the old text, or a new one of plain words.
        after.push(
          random(5) === 0
            ? 'A new line of plain words.'
            : (before[random(before.length)] as string),
        );
      }
      const [b, a] = [before.join('\n\n'), after.join('\n\n')];
      if (hasLinkOrImage(a)) withMark++;
      if (addsLinkMark(b, a))
        expect.fail(`true for ${JSON.stringify(b)} then ${JSON.stringify(a)}`);
    }
    // The generator does make marks: most of the new texts hold one.
    expect(withMark).toBeGreaterThan(3_000);
  });

  it('always answers true when a mark with a new target is put in, wherever it lands', () => {
    const random = generator(20261116);
    for (let n = 0; n < 5_000; n++) {
      const before = paragraphs(random).join('\n\n');
      const fresh = `//new-${n}.test/p`;
      const marks = [
        `[a](${fresh})`,
        `![a](${fresh})`,
        `[r]: ${fresh}`,
        `<img src=${fresh}>`,
        `<a href="${fresh}">`,
        `<https:${fresh}>`,
        `https:${fresh}`,
        `[a](\n${fresh})`,
      ];
      const mark = marks[random(marks.length)] as string;
      const at = random(before.length + 1);
      const after = before.slice(0, at) + mark + before.slice(at);
      if (!addsLinkMark(before, after)) {
        expect.fail(`false for ${JSON.stringify(mark)} at ${at} of ${JSON.stringify(before)}`);
      }
    }
  });

  it('answers false at once for a new text with no mark, and true for any mark when the old text has none', () => {
    const texts = generatedTexts().slice(0, 5_000);
    for (const text of texts) {
      if (!hasLinkOrImage(text)) expect(addsLinkMark(`See ${PLAN}.`, text)).toBe(false);
      else expect(addsLinkMark('Plain words, 3 < 4.', text)).toBe(true);
    }
  });

  it('answers true, in time, for a text whose marks overlap too much to weigh', () => {
    const tangled = [
      '[a]('.repeat(50_000),
      '<a'.repeat(100_000),
      '<a "'.repeat(50_000),
      '!['.repeat(100_000),
      ']:'.repeat(100_000),
      `${'[a]('.repeat(25_000)}${')'.repeat(100_000)}`,
      '](\\ '.repeat(50_000),
      '<a x="\n> '.repeat(20_000),
    ];
    for (const text of tangled) {
      const started = performance.now();
      expect(addsLinkMark(text, text)).toBe(true);
      // About 0.3 seconds for the slowest. Reading every extent in full would take minutes.
      expect(performance.now() - started).toBeLessThan(2_000);
    }
    // Addresses with no space between them all run to the same far end, inside the extent of
    // the first of them or of a tag that holds them all. They are weighed, and that end is read
    // once. Read again for each address, these take 10 seconds and more, and at 200,000
    // characters minutes.
    const runs = [
      'ab://('.repeat(10_000),
      `<a ${'ab://('.repeat(10_000)}`,
      `${'ab://('.repeat(5_000)}${')'.repeat(60_000)}`,
    ];
    for (const run of runs) {
      const started = performance.now();
      expect(addsLinkMark(run, run)).toBe(false);
      expect(addsLinkMark(run, `${run}(`)).toBe(true);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
    // Long texts with many marks that do not overlap are weighed as any other.
    const many = `[x](${U}/y) <b>z</b> ![p](${U}/q)\n\n`.repeat(5_000);
    expect(addsLinkMark(many, many)).toBe(false);
    expect(addsLinkMark(many, `${many}[x](${E}/y)`)).toBe(true);
  });
});
