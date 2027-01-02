import { describe, expect, it } from 'vitest';
import {
  findSecrets,
  keywordsIn,
  type Pattern,
  ruleFile,
  type SecretRule,
} from '../src/redaction/detector.ts';
import { redact } from '../src/redaction/index.ts';
import {
  type Scanner,
  scan,
  scanner,
  unrollOpenRepeats,
  withoutLeadingRuns,
} from '../src/redaction/scan.ts';
import { sessionLines } from './redaction/session-text.ts';

// DEV-13721. 100 gitleaks rules start with `[\w.-]{0,50}?` (5 of them twice), which made a search
// try 51 (or 51 x 51) lengths at every place in a run of word characters: a 7 MB Grok
// history took 15 minutes to redact. scan.ts searches without the prefix and puts it back, and
// keywordsIn finds the keywords in one search. Both must find exactly what they found before.

/** A seeded generator, so a failure repeats. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = seeded(13721);
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
const chars = (alphabet: string, length: number) =>
  Array.from({ length }, () => pick([...alphabet])).join('');
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEX = '0123456789abcdef';
const NAME = `${ALNUM}_.-`;

// What may stand before a keyword: name runs around the prefix's reach of 50 and 100, characters
// that end a run, and non-ASCII letters that fold to ASCII ones in other contexts (the long s,
// the Kelvin sign, a dotted capital I), which `[\w.-]` never takes.
const BEFORE = [
  () => '',
  () => chars(NAME, 1),
  () => chars(NAME, 49),
  () => chars(NAME, 50),
  () => chars(NAME, 51),
  () => chars(NAME, 99),
  () => chars(NAME, 100),
  () => chars(NAME, 101),
  () => chars(NAME, 160),
  () => `${chars(NAME, 30)}ſ${chars(NAME, 30)}`,
  () => `${chars(NAME, 20)}K${chars(NAME, 20)}`,
  () => `İ${chars(NAME, 10)}`,
  () => `é${chars(NAME, 60)}`,
  () => ' ',
  () => '"',
  () => '\\n',
  () => '\n',
];
const MIDDLE = ['', '_api_key', '-token', ' secret', '.id', '_SECRET_KEY', ' \t', 'Id'];
const OPERATOR = ['=', ':', ' = ', '=>', ':=', '||', ',', '>', ': ', '?='];
const QUOTE = ['', '"', "'", '`'];
const VALUE = [
  () => chars(ALNUM, pick([12, 14, 16, 20, 24, 32, 36, 40, 42, 64])),
  () => chars(HEX, pick([16, 24, 32, 40, 64])),
  () => `00${chars(`${ALNUM}=-_`, 40)}`,
  () => `su${chars(ALNUM, 12)}`,
  () => chars(`${ALNUM}+/`, pick([20, 40, 80])) + pick(['', '=', '==']),
  () => `${chars(ALNUM, 20)}${chars(HEX, 4)}`,
];
const AFTER = ['', '"', "'", ';', '\n', ' ', '\\n', ')', ',', '.', chars(NAME, 3)];

/**
 * A value in the shape of a rule's own secret: its last `([class]{n})` or `([class]{n,m})` group,
 * the class read as ranges and characters. Undefined when the rule has no such group.
 */
function ownValue(rule: SecretRule): (() => string) | undefined {
  const groups = [
    ...rule.pattern.source.matchAll(/\(\[((?:\\.|[^\]\\])+)\]\{(\d+)(?:,(\d+))?\}\)/g),
  ];
  const last = groups.at(-1);
  if (!last) return undefined;
  const alphabet = (last[1] ?? '')
    .replaceAll('\\w', `${ALNUM}_`)
    .replaceAll('\\d', '0123456789')
    .replace(/(.)-(.)/g, (_all, from: string, to: string) =>
      String.fromCharCode(
        ...Array.from(
          { length: to.charCodeAt(0) - from.charCodeAt(0) + 1 },
          (_, i) => from.charCodeAt(0) + i,
        ),
      ),
    )
    .replaceAll('\\', '');
  const low = Number(last[2]);
  const high = last[3] === undefined ? low : Math.min(Number(last[3]), low + 20);
  return () => chars(alphabet, low + Math.floor(random() * (high - low + 1)));
}

/** One keyword in a shape the generic rules look for, with something before and after it. */
function piece(keyword: string, value?: () => string): string {
  const cased = pick([
    keyword,
    keyword.toUpperCase(),
    keyword[0]?.toUpperCase() + keyword.slice(1),
  ]);
  const quote = pick(QUOTE);
  const secret = value && random() < 0.6 ? value() : pick(VALUE)();
  return `${pick(BEFORE)()}${cased}${pick(MIDDLE)}${pick(OPERATOR)}${quote}${secret}${quote}${pick(AFTER)}`;
}

/** Pieces glued with nothing, a space, a line break, an escaped one or a run of name characters. */
function glue(pieces: string[]): string {
  return pieces.map((p) => p + pick(['', '', ' ', '\n', '\\n', ', ', chars(NAME, 20)])).join('');
}

const own = new Map(
  ruleFile.rules.map((rule) => {
    const value = ownValue(rule);
    return [rule.id, glue(Array.from({ length: 150 }, () => piece(pick(rule.keywords), value)))];
  }),
);
const everyKeyword = [...new Set(ruleFile.rules.flatMap((rule) => rule.keywords))];
const shared = [
  glue(Array.from({ length: 2000 }, () => piece(pick(everyKeyword)))),
  sessionLines(60_000),
];

/** matchAll as findSecrets used it before, each match as its span and every group's indices. */
function before(pattern: Pattern, text: string): string[] {
  const regex = new RegExp(pattern.source, `${pattern.flags}dg`);
  return [...text.matchAll(regex)].map((m) => shape(m.index, m.index + m[0].length, m));
}

function after(found: Scanner, text: string): string[] {
  return [...scan(text, found)].map(({ m, start, end }) => shape(start, end, m));
}

function shape(start: number, end: number, m: RegExpExecArray): string {
  const groups = (m.indices ?? []).slice(1).map((g) => (g ? `${g[0]}-${g[1]}` : '-'));
  return `${start}-${end} ${groups.join(' ')}`;
}

describe('scan', () => {
  it('takes the generic prefix off the 100 rules that start with it, and only those', () => {
    const leads = ruleFile.rules.map((rule) => scanner(rule.pattern).parts.map((p) => p.lead));
    const count = (lead: number) => leads.filter((parts) => parts.includes(lead)).length;
    expect(count(50)).toBe(95);
    expect(count(100)).toBe(5);
    // atlassian-api-token is `<prefix>...|\b(...)`: two parts, the first with the prefix.
    expect(leads.filter((parts) => parts.length > 1)).toEqual([[50, 0]]);
  });

  it.each(ruleFile.rules.map((rule) => [rule.id, rule] as const))(
    '%s: finds exactly the matches matchAll finds, with the same groups',
    (_id, rule) => {
      const found = scanner(rule.pattern);
      for (const text of [own.get(rule.id) ?? '', ...shared]) {
        expect(after(found, text)).toEqual(before(rule.pattern, text));
      }
    },
  );

  it('is tried on text the rules match', () => {
    // Most rules with the prefix match their own pieces (69 of the 100; the others want a value
    // the pieces do not build, a UUID or a fixed head), so the test above compares matches too.
    const matched = ruleFile.rules.filter(
      (rule) =>
        rule.pattern.source.startsWith('[\\w.-]{0,50}?') &&
        before(rule.pattern, own.get(rule.id) ?? '').length > 0,
    );
    expect(matched.length).toBeGreaterThanOrEqual(65);
  });

  it('starts no match before the end of the one before it', () => {
    // The first match ends with its `.`, a name character, and the second keyword is glued to it:
    // the second match reaches back over name characters to the first's end, and no further.
    const value = chars(ALNUM, 40);
    const text = `my_cohere_key=${value}.x_cohere_key=${value} done`;
    const rule = ruleFile.rules.find((r) => r.id === 'cohere-api-token') as SecretRule;
    const found = after(scanner(rule.pattern), text);
    expect(found).toEqual(before(rule.pattern, text));
    expect(found.map((m) => Number(m.split('-')[0]))).toEqual([0, text.indexOf('x_cohere')]);
  });

  it('searches a doubled prefix with the whole pattern when its group is optional or repeated', () => {
    // DEV-14302. In `[\w.-]{0,50}?(?:[\w.-]{0,50}?a)?b` the group may be skipped, so the prefix
    // reaches 50 characters back from the `b`, not 100: on 80 `z`s and a `b` matchAll starts the
    // match at 30, and the fast path started it at 0. None of the five rules has a quantifier
    // there, so this shape only comes with a new rules.json.
    const lead = String.raw`[\w.-]{0,50}?`;
    const text = `${'z'.repeat(80)}b`;
    expect(before({ source: `${lead}(?:${lead}a)?b`, flags: '' }, text)).toEqual(['30-81 ']);
    const texts = [
      text,
      `${'z'.repeat(150)}ab`,
      ...Array.from({ length: 200 }, () => chars('zzzzab.-  ', Math.floor(random() * 300))),
    ];
    for (const quantifier of ['?', '??', '*', '*?', '+', '{0,2}', '{1}', '{2,}']) {
      const pattern: Pattern = { source: `${lead}(?:${lead}a)${quantifier}b`, flags: '' };
      const found = scanner(pattern);
      expect(
        found.parts.map((p) => p.lead),
        quantifier,
      ).toEqual([0]);
      for (const t of texts) expect(after(found, t), quantifier).toEqual(before(pattern, t));
    }
    // The shape the five rules have keeps the fast path: the group taken once, then more of the
    // pattern or nothing.
    for (const rest of ['(?:b)', 'b', '']) {
      const pattern: Pattern = { source: `${lead}(?:${lead}a)${rest}`, flags: '' };
      const found = scanner(pattern);
      expect(
        found.parts.map((p) => p.lead),
        rest,
      ).toEqual([100]);
      for (const t of texts) expect(after(found, t), rest).toEqual(before(pattern, t));
    }
  });

  it('writes an open repeat of a class as the class n times and then any number of times', () => {
    // DEV-17491. V8 pushes one backtrack entry a character for `[...]{n,}` and runs out of stack
    // on a run of a few million: unrollOpenRepeats writes it as `[...]{n}[...]*`, the same pattern.
    expect(unrollOpenRepeats('a[0-9]{11,}b')).toBe('a[0-9]{11}[0-9]*b');
    expect(unrollOpenRepeats('[a-z]{64,}?x')).toBe('[a-z]{64}[a-z]*?x');
    expect(unrollOpenRepeats(String.raw`[\]{,]{3,}[x]{2,}`)).toBe(
      String.raw`[\]{,]{3}[\]{,]*[x]{2}[x]*`,
    );
    // Only a class: bounded repeats, a character, a group and `\[` stay as they are.
    for (const kept of [
      '[a-z]{0,50}?x',
      '[a-z]{3}',
      'a{3,}',
      String.raw`\d{3,}`,
      '(?:ab){2,}',
      String.raw`\[a]{3,}`,
    ]) {
      expect(unrollOpenRepeats(kept)).toBe(kept);
    }
    const texts = Array.from({ length: 300 }, () => chars('ab]{,x0 ', Math.floor(random() * 60)));
    for (const source of [
      'a[ab]{3,}x',
      'a[ab]{3,}?x',
      '([ab]{2,})([ab]{1,}?)x?',
      String.raw`[\]{,]{2,}[ab0]{3,}?`,
    ]) {
      const pattern: Pattern = { source, flags: '' };
      for (const t of texts) expect(after(scanner(pattern), t), source).toEqual(before(pattern, t));
    }
  });

  it('compiles no rule or allowlist pattern with an open repeat', () => {
    // rules.json has open repeats of a class only (generic-api-key's `{11,}` among them), and
    // unrollOpenRepeats writes out only those: a new rules.json with another kind fails here.
    const open = /\{\d+,\}/;
    expect(
      ruleFile.rules.filter((rule) => open.test(rule.pattern.source)).map((rule) => rule.id),
    ).toContain('generic-api-key');
    const compiled = [
      ...ruleFile.rules.flatMap((rule) => [
        ...scanner(rule.pattern).parts.map((p) => p.regex.source),
        ...rule.allowlists.flatMap((list) => list.regexes.map((p) => unrollOpenRepeats(p.source))),
      ]),
      ...ruleFile.allowlist.regexes.map((p) => unrollOpenRepeats(p.source)),
    ];
    expect(compiled.filter((source) => open.test(source))).toEqual([]);
  });

  it('takes a run that opens an alternative off an allowlist pattern, with the same test()', () => {
    // DEV-17491. generic-api-key's match allowlist read a run of letters and digits to its end
    // from every place in it: 2 seconds on 40,000 characters, hours on a few MB.
    expect(withoutLeadingRuns('[a]*b|[c]*?[d]*e|x')).toBe('b|e|x');
    expect(withoutLeadingRuns('(?:[a]*b|c)d')).toBe('(?:b|c)d');
    // Not a run that opens the match: after `^`, after a group taken more than once, or `+`.
    for (const kept of ['^[a]*b', '(?:[a]*b)+d', '(?:[a]*b){2}', '[a]+b', String.raw`\[a]*b`]) {
      expect(withoutLeadingRuns(kept)).toBe(kept);
    }
    const texts = Array.from({ length: 400 }, () => chars('abcd:x-', Math.floor(random() * 40)));
    for (const source of [
      '[a-c]*?b[a-c-]*?:x',
      '(?:x|[a-c]*b[cd]*?d)c?',
      '[ab]*[cd]*?(?:[a]*?d|x)',
    ]) {
      const [was, now] = [new RegExp(source), new RegExp(withoutLeadingRuns(source))];
      expect(now.source, source).not.toBe(was.source);
      for (const t of texts) expect(now.test(t), `${source} on ${t}`).toBe(was.test(t));
    }
    // The one allowlist pattern in rules.json with such a run, and nothing else changes.
    const changed = ruleFile.rules.flatMap((rule) =>
      rule.allowlists.flatMap((list) =>
        list.regexes.filter((p) => withoutLeadingRuns(p.source) !== p.source).map(() => rule.id),
      ),
    );
    expect(changed).toEqual(['generic-api-key']);
    const generic = ruleFile.rules.find((r) => r.id === 'generic-api-key') as SecretRule;
    const allow = new RegExp(withoutLeadingRuns(generic.allowlists[1]?.regexes[0]?.source ?? ''));
    const token = chars(ALNUM, 1_000_000);
    const started = performance.now();
    allow.test(token);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(allow.test(`${token}-apigw-1:jar:`)).toBe(true);
  });

  it('reads a secret name and one token of 8 MB without running out of stack', () => {
    // DEV-17491: `password=` and 8 MB of one letter threw RangeError in generic-api-key, and the
    // source answered 500. One letter is no secret (entropy); 8 MB of base64 is one. The base64
    // repeats a block that holds no keyword and no stopword, so only generic-api-key reads it.
    const size = 8_000_000;
    expect(redact(`password=${'a'.repeat(size)}`)).toEqual({
      text: `password=${'a'.repeat(size)}`,
      found: {},
    });
    const token = 'Zq8Xw2Rk5Tn7Ym4Pv9Lc3Hd6Fg1Bj0S+/'.repeat(size / 32);
    expect(redact(`password=${token}`)).toEqual({
      text: 'password=[redacted:secret]',
      found: { secret: 1 },
    });
  }, 120_000);

  it('searches a long run of word characters in about the time of one read', () => {
    // A 1 MB line of base64 with the doubled-prefix keywords in it: before, this took 24 seconds
    // (okta, sumo and cohere most of it), and redact reads a text at least twice.
    const line = `${chars(`${ALNUM}+/`, 1_000_000)} okta sumo cohere jira atlassian`;
    const started = performance.now();
    findSecrets(line, [], keywordsIn(line));
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe('keywordsIn', () => {
  /** What keywordsIn found before: `includes` for each keyword, in the text in lower case. */
  const reference = (text: string, among: Iterable<string> = everyKeyword) => {
    const lower = text.toLowerCase();
    return new Set([...among].filter((k) => lower.includes(k)));
  };

  it('finds the keywords includes finds', () => {
    const texts = [
      ...shared,
      ...[...own.values()].slice(0, 40),
      everyKeyword.join(' '),
      everyKeyword.join(''),
      everyKeyword.map((k) => k.toUpperCase()).join('|'),
      // Overlapping keywords: `sk` in `sk_live`, `ey` in `eyjrijoi`, `xoxb` and `xoxe.xoxb-`.
      'SK_LIVE_x eyJrIjoi xoxe.xoxb-1',
      // Letters whose lower case is ASCII: the Kelvin sign is `k`, a dotted capital I is `i` and a dot.
      'Key İco- sK_test',
      '',
      'nothing to see here',
    ];
    for (const text of texts) {
      expect(keywordsIn(text)).toEqual(reference(text));
      const among = everyKeyword.filter((_, i) => i % 3 === 0);
      expect(keywordsIn(text, among)).toEqual(reference(text, among));
      expect(keywordsIn(text, [])).toEqual(new Set());
    }
  });
});

describe('redact', () => {
  it('masks the generated keys as before', () => {
    // A smoke check on the whole: redact still masks generic assignments it finds through scan.
    const value = chars(ALNUM, 40);
    expect(redact(`export COHERE_API_KEY="${value}"`).text).toBe(
      'export COHERE_API_KEY="[redacted:secret]"',
    );
  });
});
