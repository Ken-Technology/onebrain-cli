import { describe, expect, it } from 'vitest';
import { KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from '../src/agents/key-format.ts';
import { keywordsIn, ruleFile } from '../src/redaction/detector.ts';
import { redact } from '../src/redaction/index.ts';

// Hardening 28, parts A and B. Every secret here is built at run time from parts, and the agent
// key from a fixed-seed generator, so no whole token sits in this file and every run reads the
// same text.

/** mulberry32: a small generator with a fixed seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const base62 = (next: () => number, length: number) =>
  Array.from({ length }, () => ALPHABET[Math.floor(next() * 62)]).join('');
const ownKey = (next: () => number) =>
  `${KEY_PREFIX}${base62(next, KEY_ID_LENGTH)}_${base62(next, KEY_SECRET_LENGTH)}`;

const aws = `AKIA${'Z7Q4M2LXVB3KWJ5N'}`;
const stripe = ['sk', 'live', '51Habc123def456ghi789jkl'].join('_');
const email = 'nina@example.com';
const phone = '+44 20 7946 0958';
const card = '4242424242424242';
const own = ownKey(random(1));
const assigned = ['Zx9Qw3Er7', 'Ty1Ui5Op2As'].join('');
// A Slack webhook URL as a JSON writer that escapes slashes writes it: https:\/\/hooks...
const webhook = (slash: string) =>
  [
    'https:',
    '',
    ['hooks', 'slack', 'com'].join('.'),
    'services',
    'T0123ABCD',
    'B0123ABCD',
    'aB3dE5fG7hJ9kL1mN2pQ4rS6',
  ].join(slash);

// Task 25's escapes, as JSON writes them. `\\\n` starts with an escaped backslash.
const ESCAPES = [
  '\\n',
  '\\r',
  '\\t',
  '\\b',
  '\\f',
  '\\u2028',
  '\\u00e9',
  '\\u003c',
  '\\\\\\n',
  '\\"',
  '\\\\',
  '\\/',
];

/** A Claude Code user record whose message text is `raw`, as JSON writes it, escapes and all. */
const record = (raw: string) => `{"type":"user","message":{"role":"user","content":"${raw}"}}`;
const content = (line: string) => JSON.parse(line).message.content as string;
const masks = (text: string) =>
  text.match(/\[redacted:(?:secret|email|phone|card)\]/g)?.length ?? 0;
const total = (found: Partial<Record<string, number>>) =>
  Object.values(found).reduce<number>((sum, n) => sum + (n ?? 0), 0);

/** redact once gives what redact twice gives, and `found` counts each mask once. */
function expectOnePass(text: string) {
  const once = redact(text);
  expect(redact(once.text)).toEqual({ text: once.text, found: {} });
  expect(total(once.found)).toBe(masks(once.text) - masks(text));
  return once;
}

/**
 * redact on the record of `raw` gives a record that still parses, whose text is `masked` read as
 * JSON: the original with the masks in place and nothing else changed.
 */
function expectMasked(raw: string, masked: string, found: Record<string, number>) {
  const line = record(raw);
  expect(() => content(line)).not.toThrow();
  const out = expectOnePass(line);
  expect(content(out.text)).toBe(content(record(masked)));
  expect(out.found).toEqual(found);
}

describe('part A: values glued together with nothing between them', () => {
  const values = Object.entries({
    'AWS access key id': aws,
    'Stripe live key': stripe,
    'email address': email,
    'phone number': phone,
    'card number': card,
    "One Brain's own key": own,
  });
  const pairs = values.flatMap(([a, first]) =>
    values.filter(([b]) => b !== a).map(([b, second]) => [a, b, first, second] as const),
  );

  it.each(pairs)(
    '%s then %s: one redact finds what a second would, in text and in a JSON record',
    (_a, _b, first, second) => {
      expectOnePass(`key ${first}${second} end`);
      expectOnePass(`${first}${second}`);
      const out = expectOnePass(record(`key\\n${first}${second}\\nend`));
      expect(() => content(out.text)).not.toThrow();
    },
  );

  it.each([
    [aws, phone, 'secret', 'phone'],
    [aws, own, 'secret', 'secret'],
    [email, phone, 'email', 'phone'],
    [email, own, 'email', 'secret'],
    [card, phone, 'card', 'phone'],
    [own, phone, 'secret', 'phone'],
    // DEV-32571: a Stripe key ends at the `+` of the number, which no key holds.
    [stripe, phone, 'secret', 'phone'],
  ])(
    'masks both of a pair the first redact used to leave half shown: %s then %s',
    (first, second, a, b) => {
      // Before hardening 28 one of the two was found only once the other was masked.
      const found = a === b ? { [a]: 2 } : { [a]: 1, [b]: 1 };
      expect(redact(`key ${first}${second} end`)).toEqual({
        text: `key [redacted:${a}][redacted:${b}] end`,
        found,
      });
    },
  );

  it('leaves glue that hides both values from every search as it was', () => {
    // Neither value starts or ends at a word boundary here, so no search finds either: not what
    // part A is about (a second redact finds nothing more), and the same as before.
    for (const text of [
      `key ${aws}${stripe} end`,
      `key ${email}${aws} end`,
      `key ${aws}${card} end`,
      `key ${email}${card} end`,
      `key ${card}${aws} end`,
      `key ${card}${stripe} end`,
    ]) {
      expect(redact(text)).toEqual({ text, found: {} });
    }
  });

  it('masks a run of glued phone numbers whole, however long, though each hides the next', () => {
    const nanp = '(415) 555-0132';
    for (const length of [4, 5, 40]) {
      const once = expectOnePass(`call ${nanp.repeat(length)} now`);
      expect(once).toEqual({
        text: `call ${'[redacted:phone]'.repeat(length)} now`,
        found: { phone: length },
      });
      // Written both ways, and hidden by a card in front.
      const run = `${card}${phone.repeat(length)}`;
      expect(expectOnePass(run).text).toBe(`[redacted:card]${'[redacted:phone]'.repeat(length)}`);
      expect(expectOnePass(`${nanp.repeat(length)}${phone.repeat(length)}`).text).toBe(
        '[redacted:phone]'.repeat(2 * length),
      );
    }
  });

  it('follows such a run once: 1 MB of numbers that also stand alone takes no longer than its size', () => {
    const run = '+44 20 7946 (0958)'.repeat(60_000);
    const started = performance.now();
    expect(redact(run).text).toBe('[redacted:phone]'.repeat(60_000));
    // Followed from each of its numbers again, it took minutes.
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it('changes no record of 20,000 random ones on a second pass', () => {
    const next = random(28);
    const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
    const fillers = [
      'key',
      'token',
      'mail',
      'call',
      'the',
      'secret',
      '=',
      ':',
      'x',
      '1',
      'é',
      '/',
      '"',
      '-',
      '.',
    ];
    const separators = [
      '',
      '',
      '',
      ' ',
      '\n',
      '\t',
      '"',
      '\\',
      '/',
      ' ',
      ' ',
      'é',
      '<',
      ',',
      '\r',
      '\b',
      '\f',
      '=',
    ];
    let changed = 0;
    let broken = 0;
    let miscounted = 0;
    for (let i = 0; i < 20_000; i++) {
      const values = [
        aws,
        stripe,
        email,
        'ops.team@example.co.uk',
        phone,
        '(415) 555-0132',
        '4242 4242 4242 4242',
        card,
        ownKey(next),
        `ghp_${'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'}`,
        ['xoxb', '2934856102', '4857201938465', 'Qw8Er5Ty2Ui7Op3As'].join('-'),
        ['A3-Q7W9ZK-M2X8B4N6P1L', 'R5T3Y-H8J2G-C4V6D'].join('-'),
        `api_key = "${assigned}"`,
        webhook('/'),
      ];
      let text = '';
      const parts = 2 + Math.floor(next() * 6);
      for (let j = 0; j < parts; j++)
        text += (next() < 0.6 ? pick(values) : pick(fillers)) + pick(separators);
      let line = JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
      // Every other record as a writer that escapes every slash and every non-ASCII letter.
      if (i % 2 === 1) {
        line = line
          .replaceAll('/', '\\/')
          // JSON.stringify left no control character, so this is every non-ASCII one.
          .replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
      }
      const once = redact(line);
      const twice = redact(once.text);
      if (twice.text !== once.text || total(twice.found) > 0) changed += 1;
      if (total(once.found) !== masks(once.text)) miscounted += 1;
      try {
        JSON.parse(once.text);
      } catch {
        broken += 1;
      }
    }
    expect({ changed, broken, miscounted }).toEqual({ changed: 0, broken: 0, miscounted: 0 });
  }, 300_000);
});

describe('part B: a name and its value with escapes between them', () => {
  it('masks the value when escapes put more than five characters after the equals sign', () => {
    for (const gap of [
      '\\n\\n\\"',
      '\\u00a0\\"',
      '\\u00a0\\u00a0\\u00a0\\"',
      '\\r\\n\\t\\"',
      '\\u00a0',
    ]) {
      const end = gap.endsWith('\\"') ? '\\"' : ' end';
      expectMasked(`api_key =${gap}${assigned}${end}`, `api_key =${gap}[redacted:secret]${end}`, {
        secret: 1,
      });
    }
  });

  it.each(ESCAPES)('masks the value right before %s', (esc) => {
    if (esc === '\\/') {
      // Read as a slash, `/` is a character the rule takes into the value, as in plain text.
      expectMasked(
        `api_key =\\u00a0\\"${assigned}\\/ end`,
        'api_key =\\u00a0\\"[redacted:secret] end',
        {
          secret: 1,
        },
      );
      return;
    }
    expectMasked(
      `api_key =\\u00a0\\"${assigned}${esc}end`,
      `api_key =\\u00a0\\"[redacted:secret]${esc}end`,
      {
        secret: 1,
      },
    );
  });

  it.each(ESCAPES)(
    'masks the value right after %s, unless a backslash or slash stands there',
    (esc) => {
      const raw = `api_key =\\u00a0${esc}${assigned} end`;
      if (esc === '\\\\' || esc === '\\/' || esc === '\\\\\\n') {
        // Read as text, these put a backslash or a slash between the equals sign and the value, and
        // the rule allows neither there: `api_key = \value` is not masked in plain text either.
        expect(redact(`api_key = ${content(record(esc))}${assigned} end`).found).toEqual({});
        expectMasked(raw, raw, {});
        return;
      }
      expectMasked(raw, `api_key =\\u00a0${esc}[redacted:secret] end`, { secret: 1 });
    },
  );
});

describe('part B: a URL whose slashes are written \\/', () => {
  it('is masked whole, with and without its scheme, as when its slashes are plain', () => {
    expect(redact(`see ${webhook('/')} end`).text).toBe('see [redacted:secret] end');
    expectMasked(`see ${webhook('\\/')} end`, 'see [redacted:secret] end', { secret: 1 });
    const bare = webhook('\\/').slice('https:\\/\\/'.length);
    expectMasked(`see ${bare} end`, 'see [redacted:secret] end', { secret: 1 });
  });

  it.each(ESCAPES)('is masked right after %s', (esc) => {
    expectMasked(`key${esc}${webhook('\\/')} end`, `key${esc}[redacted:secret] end`, { secret: 1 });
  });

  it.each(ESCAPES)('is masked right before %s', (esc) => {
    if (esc === '\\/') {
      // The rule takes a slash into the URL's last part, as it does in plain text.
      expectMasked(`key ${webhook('\\/')}\\/ end`, 'key [redacted:secret] end', { secret: 1 });
      return;
    }
    expectMasked(`key ${webhook('\\/')}${esc}end`, `key [redacted:secret]${esc}end`, { secret: 1 });
  });
});

describe('what the views and the later searches rely on', () => {
  it('has keywords in lower case ASCII, none holding a space, tab, quote, slash, backslash, bracket or colon', () => {
    // A view reads an escape as a tab, a quote, a slash, or a space and a backslash or slash, and a
    // mask is `[redacted:<kind>]`: a keyword in a view or in the masked text stands in the text
    // or in a mask, so keywordsIn need not read the masked text for every keyword.
    const keywords = ruleFile.rules.flatMap((rule) => rule.keywords);
    expect(keywords.length).toBeGreaterThan(200);
    expect(keywords.filter((k) => !/^[\x21-\x7e]+$/.test(k) || k !== k.toLowerCase())).toEqual([]);
    expect(keywords.filter((k) => /[\s"/\\[\]:]/.test(k))).toEqual([]);
    expect([
      ...keywordsIn(
        '[redacted:secret] [redacted:email] [redacted:phone] [redacted:card] [redacted:iban] [redacted:ssn]',
      ),
    ]).toEqual(['secret']);
  });
});
