import { randomInt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from '../src/agents/key-format.ts';
import { DEFAULT_THRESHOLDS } from '../src/loop/thresholds.ts';
import { cutWindows } from '../src/loop/windows.ts';
import { ruleFile } from '../src/redaction/detector.ts';
import { redact } from '../src/redaction/index.ts';

// Hardening 25. A captured session is the AI client's JSON lines: a line break inside a message is
// the two characters `\n`. Many rules start a match only at a word boundary, and the letter of an
// escape is a word character, so a value at the start of a line of a message was stored whole.
// Every secret here is built at run time from parts, and the agent key from random base62 as
// createKey builds one, so no whole token sits in this file.
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const base62 = (length: number) =>
  Array.from({ length }, () => ALPHABET.charAt(randomInt(62))).join('');

const VALUES = [
  // gitleaks rules that start with \b, from three vendors.
  {
    name: '1Password secret key',
    kind: 'secret',
    value: ['A3-Q7W9ZK-M2X8B4N6P1L', 'R5T3Y-H8J2G-C4V6D'].join('-'),
  },
  { name: 'AWS access key id', kind: 'secret', value: `AKIA${'Z7Q4M2LXVB3KWJ5N'}` },
  {
    name: 'Stripe live key',
    kind: 'secret',
    value: ['sk', 'live', '51Habc123def456ghi789jkl'].join('_'),
  },
  // One Brain's own key (own-keys.ts), and gitleaks rules with no leading boundary.
  {
    name: 'One Brain agent key',
    kind: 'secret',
    value: `${KEY_PREFIX}${base62(KEY_ID_LENGTH)}_${base62(KEY_SECRET_LENGTH)}`,
  },
  { name: 'GitHub token', kind: 'secret', value: `ghp_${'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'}` },
  {
    name: 'Slack bot token',
    kind: 'secret',
    value: ['xoxb', '2934856102', '4857201938465', 'Qw8Er5Ty2Ui7Op3As'].join('-'),
  },
  { name: 'email address', kind: 'email', value: 'nina@example.com' },
  { name: 'international phone number', kind: 'phone', value: '+44 20 7946 0958' },
  { name: 'North American phone number', kind: 'phone', value: '(415) 555-0132' },
  { name: 'card number in groups', kind: 'card', value: '4242 4242 4242 4242' },
  { name: 'card number', kind: 'card', value: '4242424242424242' },
] as const;

// Each escape as JSON writes it. `\\\n` starts with an escaped backslash, so its run is odd. The
// last three were not in the brief: a Stripe key right before them was stored whole too.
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

/**
 * redact on the record of `raw` gives a record that still parses, whose text is `masked` read as
 * JSON: the original with the masks in place and nothing else changed (point 2 of the brief).
 */
function expectMasked(raw: string, masked: string, found: Record<string, number>) {
  const line = record(raw);
  expect(() => content(line)).not.toThrow();
  const out = redact(line);
  expect(content(out.text)).toBe(content(record(masked)));
  expect(out.found).toEqual(found);
}

describe.each(VALUES)('$name next to a JSON escape', ({ kind, value }) => {
  const mask = `[redacted:${kind}]`;

  it('is masked after a space, which is what the cases below hold it to', () => {
    expectMasked(`key ${value} end`, `key ${mask} end`, { [kind]: 1 });
  });
  it.each(ESCAPES)('is masked right after %s, and the escape stays', (esc) => {
    expectMasked(`key${esc}${value} end`, `key${esc}${mask} end`, { [kind]: 1 });
  });
  it.each(ESCAPES)('is masked right before %s, and the escape stays', (esc) => {
    expectMasked(`key ${value}${esc}end`, `key ${mask}${esc}end`, { [kind]: 1 });
  });
  it.each(ESCAPES)('is masked between two %s', (esc) => {
    expectMasked(`key${esc}${value}${esc}end`, `key${esc}${mask}${esc}end`, {
      [kind]: 1,
    });
  });
  it('after an escaped backslash, the letter is text glued to the value, as in plain text', () => {
    // `\\n` is a backslash, then the letter n: nothing is blanked, and the value is read as it is
    // in `key n<value>`, where an n glued to it hides a value that starts at a word boundary.
    const out = redact(record(`key\\\\n${value} end`));
    const plain = redact(`n${value} end`);
    expect(content(out.text)).toBe(`key\\${plain.text}`);
    expect(out.found).toEqual(plain.found);
  });
});

describe('values side by side', () => {
  const [onePassword, aws, stripe, own, , , email, phone, nanp, card] = VALUES.map((v) => v.value);
  it.each(ESCAPES)('masks two values separated only by %s, each on its own', (esc) => {
    expectMasked(`${aws}${esc}${stripe}`, `[redacted:secret]${esc}[redacted:secret]`, {
      secret: 2,
    });
    expectMasked(`${onePassword}${esc}${own}`, `[redacted:secret]${esc}[redacted:secret]`, {
      secret: 2,
    });
    expectMasked(`${phone}${esc}${nanp}`, `[redacted:phone]${esc}[redacted:phone]`, {
      phone: 2,
    });
    expectMasked(`${card}${esc}${email}`, `[redacted:card]${esc}[redacted:email]`, {
      card: 1,
      email: 1,
    });
  });

  it('masks a private key whose line breaks are escapes whole, and the record stays JSON', () => {
    const body = 'MIIEowIBAAKCAQEAx7Q4m2LXvB3kWJ5nZ9a';
    const key = [
      `-----BEGIN ${'RSA PRIVATE'} KEY-----`,
      body,
      body.split('').reverse().join(''),
      `-----END ${'RSA PRIVATE'} KEY-----`,
    ].join('\\n');
    expectMasked(`here:\\n${key}\\nthanks`, 'here:\\n[redacted:secret]\\nthanks', { secret: 1 });
  });

  it('masks a value in quotes inside a JSON record, where every quote is an escape', () => {
    // Plain text masks these; in a record the quotes are `\"`, which no rule reads as a quote.
    expectMasked('api_key = \\"Zx9Qw3Er7Ty1Ui5Op2As\\"', 'api_key = \\"[redacted:secret]\\"', {
      secret: 1,
    });
    expectMasked(
      'const API_TOKEN = \\"Zx9Qw3Er7Ty1Ui5Op2As\\";\\nnext',
      'const API_TOKEN = \\"[redacted:secret]\\";\\nnext',
      { secret: 1 },
    );
  });

  it('moves a mask off an escape it would split, so it covers a whole escape or none of it', () => {
    // In plain text the curl rule masks the quoted user and password with their quotes. Read with
    // `\"` as ` "`, the match starts on the quote of the first escape: the mask starts after that
    // escape and takes the whole second one.
    expect(redact('run curl -u "admin:Zx9Qw3Er7Ty1" now').text).toBe(
      'run curl -u [redacted:secret] now',
    );
    expectMasked(
      'run curl -u \\"admin:Zx9Qw3Er7Ty1\\" now',
      'run curl -u \\"[redacted:secret] now',
      { secret: 1 },
    );
  });

  it('reads the keyword check once for the text and every reading of it', () => {
    // findSecrets runs a rule on the text and on each reading of it only when one of the rule's
    // keywords is in the text, so one keyword check serves them all. A text with an escape has up
    // to three readings (index.ts): one where an escape is a tab, a quote, or a space and the
    // backslash or slash it escapes; one where `\/` is a slash alone; and, since task 109, one
    // where each printable `\uXXXX` is the character it names. The first two differ from the text
    // only in those characters, and no keyword holds one (checked here). The third can spell a
    // keyword the text holds only escaped; such a keyword is not looked for, as JSON writers write
    // a keyword's ASCII letters, digits and `-._=~` as themselves.
    const keywords = ruleFile.rules.flatMap((rule) => rule.keywords);
    expect(keywords.length).toBeGreaterThan(200);
    expect(keywords.filter((keyword) => /[\s"\\/]/.test(keyword))).toEqual([]);
  });

  it('treats a line break written as an escape inside a value as a line break, as plain text does', () => {
    // An escape is the character it stands for: a value cut by a line break is two pieces, and
    // each is masked only when a rule finds it alone, in JSON as in plain text. The head of this
    // Stripe key is a key on its own and is masked; the tail is not, and stays.
    const head = ['sk', 'live', '51Habc123de'].join('_');
    expectMasked(`key ${head}\\nf456ghi789jkl end`, 'key [redacted:secret]\\nf456ghi789jkl end', {
      secret: 1,
    });
    const split = `key AKIA${'Z7Q4M2'}\\n${'LXVB3KWJ5N'} end`;
    expect(redact(`key AKIA${'Z7Q4M2'}\n${'LXVB3KWJ5N'} end`).found).toEqual({});
    expectMasked(split, split, {});
    // Both give what redact gives the message as it reads.
    for (const raw of [`key ${head}\\nf456ghi789jkl end`, split]) {
      const masked = redact(record(raw));
      const asRead = redact(content(record(raw)));
      expect(content(masked.text)).toBe(asRead.text);
      expect(masked.found).toEqual(asRead.found);
    }
  });

  // What this guards is a scan that looks back over a run of backslashes from each escape, which
  // is quadratic in the run: written that way on purpose, redact took 17 and 43 seconds for the two
  // backslash shapes at 150,000 characters. The linear code takes 0.02 to 0.15 seconds per shape
  // at that length, so a 3-second bound has room for a runner 20 times slower and still fails
  // that scan by 6 times or more. A growth ratio cannot be used here: from 150,000 to 600,000
  // characters a shared runner measured the linear code 12 to 18 times slower (each escape is a
  // match object, so the large text brings garbage collection), where a quadratic scan gives 16,
  // and the ratio failed now and then (DEV-19728). Up to three runs: one under the bound
  // is enough, so a stall that lands on one run does not count.
  it('reads long runs of backslashes and many escapes in time a quadratic scan cannot reach', () => {
    const shapes: [string, (size: number) => string][] = [
      ['backslashes', (size) => `${'\\'.repeat(size + 1)}n${VALUES[1].value}`],
      ['escaped backslashes', (size) => `${'\\\\'.repeat(size / 2)}n${VALUES[1].value}`],
      ['escaped line breaks', (size) => `${'\\n'.repeat(size)}${VALUES[7].value}`],
      ['unicode escapes', (size) => `${'\\u00e9'.repeat(size / 3)}${VALUES[0].value}`],
    ];
    for (const [name, shape] of shapes) {
      const text = shape(150_000);
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3 && best >= 3_000; run++) {
        const started = performance.now();
        redact(text);
        best = Math.min(best, performance.now() - started);
      }
      expect(best, `${name}: ${best.toFixed(0)} ms`).toBeLessThan(3_000);
    }
  }, 120_000);
});

describe('a Claude Code session read by the loop', () => {
  it.each([
    ['+44 20 7946 0958', /[0-9]/],
    ['(415) 555-0132', /[0-9]/],
  ])(
    'shows the mask, and no digit of %s, at the start of the second line of a message',
    (number, digit) => {
      const line = JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        userType: 'external',
        cwd: '/work/acme',
        sessionId: 'sess-one',
        version: '2.1.40',
        gitBranch: 'main',
        type: 'user',
        message: {
          role: 'user',
          content: `Call me back on my mobile.\n${number} works after lunch.`,
        },
        uuid: 'u-one',
        timestamp: '2026-11-16T09:00:00.000Z',
      });
      expect(line).toContain(`\\n${number}`);
      const { text, found } = redact(`${line}\n`);
      expect(found).toEqual({ phone: 1 });
      const windows = cutWindows({ kind: 'session', text }, DEFAULT_THRESHOLDS).join('');
      expect(windows).toContain('Call me back on my mobile.\n[redacted:phone] works after lunch.');
      expect(windows).not.toMatch(digit);
    },
  );
});

describe('text with no backslash', () => {
  it('is redacted byte for byte as it was before hardening 25', () => {
    const [onePassword, aws, stripe, own, github, slack] = VALUES.map((v) => v.value);
    const privateKey = [
      `-----BEGIN ${'RSA PRIVATE'} KEY-----`,
      'MIIEowIBAAKCAQEAx7Q4m2LXvB3kWJ5nZ9a',
      'a9Zn5JWk3BvXL2m4Q7xAEQACKAABIwoEIIM',
      `-----END ${'RSA PRIVATE'} KEY-----`,
    ].join('\n');
    const texts = [
      `Deploy key is ${stripe}`,
      `Key ${stripe}, then more. My key is ${stripe}.`,
      `The AWS key ${aws} leaked, and ${onePassword} too`,
      `token for CI: ${github} and the bot ${slack}`,
      `my key is ${own} ok, and x${own}abc ok`,
      'api_key = "Zx9Qw3Er7Ty1Ui5Op2As" but the api key rotation is weekly; password: changeme',
      'Write to jane.doe+acme@example.co.uk today, or nina@example.com',
      'Call +44 20 7946 0958 or (415) 555-0132.',
      'Card 4242 4242 4242 4242 on file; order 4242 4242 4242 4241 shipped; 4242-4242-4242-4242',
      `Call me.\n+44 20 7946 0958 works.\tMail\tnina@example.com\r\n(415) 555-0132`,
      `${aws}\n${stripe}\t${onePassword}`,
      'ref+44 20 7946 0958, id4242424242424242x, mail@x, a@b.co',
      '{"type":"user","message":{"content":"Call +1 415 555 0132 or mail ops@example.com"}}',
      `{"type":"user","message":{"content":"key ${aws} and ${stripe}"}}`,
      'Version 1.2.3 shipped on 2026-11-13 with 42 users. Call extension 1234. Price 1,234,567.89 USD.',
      `Here it is:\n${privateKey}\nthanks`,
      'Café crème at nina@exämple.com, +33 1 23 45 67 89, ünïcödé',
      'nothing to see here',
      '',
    ];
    expect(texts.every((text) => !text.includes('\\'))).toBe(true);
    expect(texts.map((text) => redact(text))).toMatchInlineSnapshot(`
      [
        {
          "found": {
            "secret": 1,
          },
          "text": "Deploy key is [redacted:secret]",
        },
        {
          "found": {
            "secret": 2,
          },
          "text": "Key [redacted:secret], then more. My key is [redacted:secret].",
        },
        {
          "found": {
            "secret": 2,
          },
          "text": "The AWS key [redacted:secret] leaked, and [redacted:secret] too",
        },
        {
          "found": {
            "secret": 2,
          },
          "text": "token for CI: [redacted:secret] and the bot [redacted:secret]",
        },
        {
          "found": {
            "secret": 2,
          },
          "text": "my key is [redacted:secret] ok, and x[redacted:secret] ok",
        },
        {
          "found": {
            "secret": 1,
          },
          "text": "api_key = "[redacted:secret]" but the api key rotation is weekly; password: changeme",
        },
        {
          "found": {
            "email": 2,
          },
          "text": "Write to [redacted:email] today, or [redacted:email]",
        },
        {
          "found": {
            "phone": 2,
          },
          "text": "Call [redacted:phone] or [redacted:phone].",
        },
        {
          "found": {
            "card": 2,
          },
          "text": "Card [redacted:card] on file; order 4242 4242 4242 4241 shipped; [redacted:card]",
        },
        {
          "found": {
            "email": 1,
            "phone": 2,
          },
          "text": "Call me.
      [redacted:phone] works.	Mail	[redacted:email]
      [redacted:phone]",
        },
        {
          "found": {
            "secret": 3,
          },
          "text": "[redacted:secret]
      [redacted:secret]	[redacted:secret]",
        },
        {
          "found": {
            "email": 1,
          },
          "text": "ref+44 20 7946 0958, id4242424242424242x, mail@x, [redacted:email]",
        },
        {
          "found": {
            "email": 1,
            "phone": 1,
          },
          "text": "{"type":"user","message":{"content":"Call [redacted:phone] or mail [redacted:email]"}}",
        },
        {
          "found": {
            "secret": 2,
          },
          "text": "{"type":"user","message":{"content":"key [redacted:secret] and [redacted:secret]"}}",
        },
        {
          "found": {},
          "text": "Version 1.2.3 shipped on 2026-11-13 with 42 users. Call extension 1234. Price 1,234,567.89 USD.",
        },
        {
          "found": {
            "secret": 1,
          },
          "text": "Here it is:
      [redacted:secret]
      thanks",
        },
        {
          "found": {
            "phone": 1,
          },
          "text": "Café crème at nina@exämple.com, [redacted:phone], ünïcödé",
        },
        {
          "found": {},
          "text": "nothing to see here",
        },
        {
          "found": {},
          "text": "",
        },
      ]
    `);
  });
});
