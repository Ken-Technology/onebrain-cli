import { maskSecrets, redact } from '@useonebrain/sdk/redaction';
import { describe, expect, it } from 'vitest';
import { findSecrets, keywordsIn, ruleFile } from '../src/redaction/detector.ts';

// DEV-32571, the gaps left open at the release of 0.3.0: a key of a known shape behind an escape
// that is not JSON's, or with `_` or `-` glued to it, stayed readable in prompts, sessions and
// saves. No whole key may sit in the repository: each is made at run time by a seeded generator.

/** mulberry32: the same keys on every run. */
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
const next = random(32571);
const from = (alphabet: string) => (length: number) =>
  Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
const DIGITS = '0123456789';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const digits = from(DIGITS);
const hex = from(`${DIGITS}abcdef`);
const letters = from(`${LOWER}${LOWER.toUpperCase()}`);
const base62 = from(`${DIGITS}${LOWER}${LOWER.toUpperCase()}`);
const base32 = from('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567');
const lower36 = from(`${DIGITS}${LOWER}`);

/** Twenty kinds of key, each of the shape its gitleaks rule knows. */
const KEYS: Record<string, string> = {
  Stripe: ['sk', 'live', base62(24)].join('_'),
  Google: `AIza${base62(35)}`,
  Anthropic: ['sk', 'ant', 'api03', `${base62(93)}AA`].join('-'),
  OpenAI: ['sk-', base62(20), 'T3Blbk', 'FJ', base62(20)].join(''),
  JWT: [`ey${base62(20)}`, `ey${base62(30)}`, base62(30)].join('.'),
  AWS: `AKIA${base32(16)}`,
  GitHub: `ghp_${base62(36)}`,
  GitLab: `glpat-${base62(20)}`,
  Slack: ['xoxb', digits(11), digits(12), base62(24)].join('-'),
  SendGrid: ['SG', base62(22), base62(43)].join('.'),
  npm: `npm_${lower36(36)}`,
  DigitalOcean: ['dop', 'v1', hex(64)].join('_'),
  'Hugging Face': `hf_${letters(34)}`,
  Databricks: `dapi${hex(32)}`,
  Notion: `ntn_${digits(11)}${base62(35)}`,
  Postman: ['PMAK', hex(24), hex(34)].join('-'),
  Shopify: `shpat_${hex(32)}`,
  Linear: `lin_api_${base62(40)}`,
  Sentry: `sntryu_${hex(64)}`,
  'One Brain': ['ob', base62(12), base62(32)].join('_'),
};
const kinds = Object.entries(KEYS);

/** How each caller masks: a save, a session's source, and a prompt or a message. */
const MASKS: [string, (text: string) => string][] = [
  ['save', (text) => redact(text).text],
  ['session', (text) => redact(text, { toolOutput: true }).text],
  ['prompt', (text) => maskSecrets(text).text],
];

/** Whether twelve characters in a row of the key are left in the text. */
function readable(text: string, key: string): boolean {
  for (let at = 0; at + 12 <= key.length; at += 4) {
    if (text.includes(key.slice(at, at + 12))) return true;
  }
  return false;
}

/** Where a key stands behind an escape in what a tool prints. `K` is the key. */
const BEHIND: [string, string][] = [
  ['a percent escape, as a URL in a URL', 'see https://x.example/cb%3Ftoken%3DK%26next%3D1 ok'],
  ['a lower-case percent escape', 'see https://x.example/cb%3ftoken%3dK%26next ok'],
  ['one encoded twice', 'u=https%3A%2F%2Fy.example%2Fcb%253Ftoken%253DK%2526next ok'],
  ['one encoded three times', 'u=cb%25253Ftoken%25253DK%252526next ok'],
  ['an encoded space', 'Authorization%3A%20Bearer%20K%0D%0A ok'],
  ['an encoded quote', 'body=%7B%22token%22%3A%22K%22%7D ok'],
  ["a shell's hex escape", "echo $'token\\x3dK\\x26next' ok"],
  ['a hex escape in capitals', "b'token\\x3DK\\x0A' ok"],
  ['an octal escape', "printf $'token\\075K\\046next' ok"],
  ['a long unicode escape', 'token\\U0000003dK\\U00000026 ok'],
  ['a hex escape in a JSON record', '{"cmd":"echo $\'token\\\\x3dK\\\\x26\'"}'],
  ['a percent escape in a JSON record', '{"out":"GET /cb%3Ftoken%3DK%26next HTTP/1.1\\nHost: x"}'],
];

describe('a key behind an escape that is not JSON\u2019s', () => {
  it.each(BEHIND)('is masked behind %s, for every kind and caller', (_name, written) => {
    const left: string[] = [];
    for (const [kind, key] of kinds) {
      for (const [caller, mask] of MASKS) {
        if (readable(mask(written.replace('K', key)), key)) left.push(`${kind} in a ${caller}`);
      }
    }
    expect(left).toEqual([]);
  });

  // In a session a key that reads as random may take what is glued to it into its mask
  // (tool-output.ts), so what stays around it is held for a save.
  it('leaves the text around the key as it was written', () => {
    for (const [, written] of BEHIND) {
      for (const [kind, key] of kinds) {
        expect(redact(written.replace('K', key)).text, `${kind}: ${written}`).toBe(
          written.replace('K', '[redacted:secret]'),
        );
      }
    }
  });

  it('keeps a JSON record a JSON record', () => {
    for (const [kind, key] of kinds) {
      const record = JSON.stringify({ cmd: `echo $'t\\x3d${key}\\x26'`, out: `a%3D${key}\n` });
      expect(JSON.parse(redact(record).text), kind).toEqual({
        cmd: "echo $'t\\x3d[redacted:secret]\\x26'",
        out: 'a%3D[redacted:secret]\n',
      });
      const inSession = redact(record, { toolOutput: true }).text;
      expect(readable(inSession, key), kind).toBe(false);
      expect(Object.keys(JSON.parse(inSession)), kind).toEqual(['cmd', 'out']);
    }
  });

  it('masks a key whose own characters are escaped, with the escapes at its ends', () => {
    const hook = ['https://hooks', 'slack', `com/services/T${base62(8)}/B${base62(8)}/`].join('.');
    const written = encodeURIComponent(`${hook}${base62(24)}`);
    expect(written).toContain('%2F');
    expect(redact(`open ${written} now`).text).toBe('open [redacted:secret] now');
    // A percent sign that is the key's own: the mask takes the escapes it starts and ends on.
    const own = KEYS['One Brain'] ?? '';
    expect(
      redact(`a %6F${own.slice(1, -1)}%${own.charCodeAt(own.length - 1).toString(16)} b`).text,
    ).toBe('a [redacted:secret] b');
  });

  it('reads a colour code that is written out as the code it is, for a source', () => {
    for (const [open, close] of [
      ['\\x1b[31m', '\\x1b[0m'],
      ['\\033[1;32m', '\\033[0m'],
      ['\\e[32m', '\\e[0m'],
    ]) {
      for (const [kind, key] of kinds) {
        const text = `stdout='${open}${key}${close}' ok`;
        expect(readable(redact(text, { toolOutput: true }).text, key), `${kind} ${open}`).toBe(
          false,
        );
      }
    }
  });

  it('leaves ordinary text with such escapes alone', () => {
    const sha = '3f1c9a7e2b4d6f8091a2b3c4d5e6f708192a3b4c';
    for (const text of [
      'printf("%02d:%02d %10s %5.2f%%\\n", h, m, name, pct) and "%20s|%-8d|%x"',
      'https://example.com/search?q=cold%20email%20tips&lang=en%2DUS&next=%2Fhome%3Ftab%3D2',
      'C:\\x64\\Release\\101\\tools, \\\\server\\share\\e2e and C:\\Users\\nina\\b12',
      "sed -E 's/(a)(b)/\\2\\1/' file, grep -P '\\x41\\d+' and tr '\\012' ' '",
      'echo -e "\\033[1;32mdone\\033[0m" && printf "\\e[0m\\x1b[2K"',
      'width: 100%; color: #25ae3d; margin: 50%25; opacity: 80%',
      '/package/%40types%2Fnode and %40scope%2Fpkg%401.2.3?q=50%40off',
      `https://sourcegraph.com/search?q=repo%3Aacme%2Fshop%40${sha}%2Fsrc`,
      '{"out":"{\\"stdout\\":\\"line one\\\\nline two\\\\tend\\"}"}',
    ]) {
      for (const [caller, mask] of MASKS) expect(mask(text), `${text} in a ${caller}`).toBe(text);
    }
  });

  // DEV-32584: a board's token counts only where no letter or digit stands before it, and an
  // escape ends in one. Behind the escape it is read as behind the character the escape names.
  it("masks a board's token behind an escape, and leaves a name that only has its start", () => {
    const token = `obb_${base62(43)}`;
    const name = `knobb_${'setting_name_'.repeat(4)}`;
    for (const [caller, mask] of MASKS) {
      for (const [before, after] of [
        ['cb%3Fboard%3D', '%26next'],
        ['board\\x3d', '\\x26next'],
        ['board\\075', '\\046next'],
      ]) {
        // A session and a prompt may take the escape's two characters with it, as before.
        const masked = mask(`${before}${token}${after}`);
        expect(masked, caller).not.toContain(token.slice(0, 12));
        if (caller === 'save') expect(masked).toBe(`${before}[redacted:secret]${after}`);
        expect(mask(`${before}${name}${after}`), caller).toBe(`${before}${name}${after}`);
      }
      // The escape names a letter, so the token has a letter before it, as in `K<token>`: a
      // save leaves it, as it leaves that. A session masks a long random word anyway.
      if (caller === 'save') expect(mask(`a%4B${token} end`)).toBe(`a%4B${token} end`);
    }
  });

  // One more reading of the text, in one pass: 100 kB of the worst text takes a few ms.
  it('is read in step with its length', () => {
    const { Stripe: key = '' } = KEYS;
    for (const part of ['%', '%2', '%25', '%3D', '\\x3d', '\\033[31m', `%3D${key}`, `_${key}_`]) {
      const text = part.repeat(Math.ceil(100_000 / part.length));
      for (const [caller, mask] of MASKS) {
        const start = performance.now();
        mask(text);
        expect(performance.now() - start, `${part} in a ${caller}`).toBeLessThan(5_000);
      }
    }
  });
});

describe('a key with `_` or `-` glued to it', () => {
  // These rules of gitleaks have no end of their own, or one that takes `_` and `-` as the key's.
  const bounded = kinds.filter(([kind]) => kind !== 'One Brain');

  it.each([
    ['a file name', 'cat K-backup.txt', 'cat [redacted:secret]-backup.txt'],
    ['a suffix', 'the key K_old works', 'the key [redacted:secret]_old works'],
    ['Markdown italics', 'it is _K_ today', 'it is _[redacted:secret]_ today'],
    ['Markdown bold', 'it is __K__ today', 'it is __[redacted:secret]__ today'],
    ['a name before it', 'open key_K.txt', 'open key_[redacted:secret].txt'],
  ])('is masked in %s, and the mark stays', (_name, written, masked) => {
    for (const [kind, key] of bounded) {
      for (const [caller, mask] of MASKS) {
        expect(readable(mask(written.replace('K', key)), key), `${kind} in a ${caller}`).toBe(
          false,
        );
      }
      // A key that may hold `_` or `-` itself takes the mark into its mask.
      if (/GitLab|Google|Anthropic|JWT|Slack|SendGrid/.test(kind)) continue;
      expect(redact(written.replace('K', key)).text, kind).toBe(masked);
    }
  });

  // Four rules write an end of their own: a word boundary inside the key (OpenAI's project keys),
  // `|\b`, `[^\w-]`, and one that took the character behind the key into the mask.
  it('ends a key at `_` and `-` also where its rule writes its own end', () => {
    const own: [string, string][] = [
      ['OpenAI project', ['sk-proj-', base62(74), 'T3Blbk', 'FJ', base62(74)].join('')],
      ['Perplexity', `pplx-${base62(48)}`],
      ['OpenShift', `sha256~${base62(43)}`],
      [
        'Sentry org',
        ['sntrys_eyJpYXQiO', base62(20), 'LCJyZWdpb25fdXJs', base62(20), '_', base62(43)].join(''),
      ],
    ];
    for (const [kind, key] of own) {
      expect(redact(`the key ${key} works`).text, kind).toContain('[redacted:secret]');
      for (const [written, masked] of [
        ['the key K_old works', 'the key [redacted:secret]_old works'],
        ['cat K-backup.txt', 'cat [redacted:secret]-backup.txt'],
        ['open key_K.txt', 'open key_[redacted:secret].txt'],
      ] as const) {
        for (const [caller, mask] of MASKS) {
          expect(readable(mask(written.replace('K', key)), key), `${kind}, ${caller}`).toBe(false);
        }
        // Sentry's first pattern, which is as it was, takes the character behind the key too.
        if (kind === 'Sentry org') continue;
        expect(redact(written.replace('K', key)).text, `${kind}: ${written}`).toBe(masked);
      }
    }
  });

  // Every second pattern starts at a word's start or after one `_`, and a rule that wrote an end
  // has the wide one, outside the key's group.
  it('gives every second pattern the same start, and the wide end where its rule had one', () => {
    for (const { id, pattern, glued: wide } of ruleFile.rules.filter((rule) => rule.glued)) {
      expect(wide?.source, id).toMatch(/^(?:\(\?i\))?\(\?:\\b\|_\)\(/);
      const hadEnd = /(?:\|\$(?:\|\\b)?\)|\\b)$/.test(pattern.source);
      const isWide = /\)\(\?:\[\^A-Za-z0-9\]\|\$\)$|\)\(\?:\[\^A-Za-za-zA-Z0-9\]\|\$\)$/.test(
        wide?.source ?? '',
      );
      expect(isWide, id).toBe(hadEnd);
    }
  });

  it('masks each of two keys that one `_` parts', () => {
    const { AWS: aws = '', Stripe: stripe = '' } = KEYS;
    expect(redact(`${aws}_${aws}_${aws}`).text).toBe(
      '[redacted:secret]_[redacted:secret]_[redacted:secret]',
    );
    expect(redact(`${stripe}_${aws}-${stripe}`).text).toBe(
      '[redacted:secret]_[redacted:secret]-[redacted:secret]',
    );
  });

  // The wider end alone took the start of the second key into the first and left the rest of it
  // readable, where main masked it: so it is a second search, and the first one still runs.
  it('masks both of two keys in one word, as the search without the wider end does', () => {
    const authress = () =>
      [`ext_${base62(8)}`, base62(5), `acc-${base62(14)}`, base62(40)].join('.');
    const [first, second] = [authress(), authress()];
    expect(redact(`the key ${second} end`).text).toBe('the key [redacted:secret] end');
    for (const [caller, mask] of MASKS) {
      const got = mask(`_${first}+-${second} end`);
      expect(readable(got, first), caller).toBe(false);
      expect(readable(got, second), caller).toBe(false);
    }
  });

  it('is a second pattern of the rules that know a key by its shape, and changes no first one', () => {
    const glued = ruleFile.rules.filter((rule) => rule.glued);
    expect(glued).toHaveLength(62);
    for (const { id, pattern, glued: wide } of glued) {
      expect(() => new RegExp(wide?.source ?? '(', `${wide?.flags}dg`), id).not.toThrow();
      expect(wide?.source, id).not.toBe(pattern.source);
      // Not the rules that know a value by the name before it, nor the two whose shape text has.
      expect(pattern.source, id).not.toContain('[\\w.-]{0,50}?');
      expect(id).not.toMatch(/^(?:sourcegraph|square)-access-token$/);
    }
  });

  // A second pattern starts at each `_`, where the first starts only where a word does: a run of
  // a rule's keyword between `_` is the most it can be given to read.
  it('reads a run of each keyword between `_` in step with its length', () => {
    const rules = ruleFile.rules.filter((rule) => rule.glued);
    const slow: string[] = [];
    for (const word of new Set(rules.flatMap((rule) => rule.keywords))) {
      for (const unit of [`_${word}`, `${word}_`, `_${word}${'a'.repeat(40)}`, `_${word}-`]) {
        const text = unit.repeat(Math.ceil(100_000 / unit.length));
        const keywords = keywordsIn(text);
        const ms = () => {
          const start = performance.now();
          findSecrets(text, [], keywords, 'second');
          return performance.now() - start;
        };
        // One that was slow is read twice more: the machine may be busy.
        if (ms() >= 500 && ms() >= 500 && ms() >= 500) slow.push(unit);
      }
    }
    expect(slow).toEqual([]);
  });

  // A longer word of the key's own characters is an id or a hash as often as a key: it stays.
  it('leaves a longer run of letters and digits as it is', () => {
    const { AWS: aws = '', Databricks: databricks = '' } = KEYS;
    for (const text of [
      `id ${aws}Q7 ok`,
      `x${databricks} ok`,
      `s3://bucket/${databricks}0a/part`,
    ]) {
      expect(redact(text).text).toBe(text);
    }
  });

  // The search of before finds this Stripe key only once the key before it is a mask. The second
  // search finds the AWS key inside it at once, and that may not stand in the first one's way.
  it('masks what was masked before, also where that took a second round', () => {
    const flutterwave = `${['FLWSECK', 'TEST'].join('_')}-${from('abcdefgh0123456789')(32)}-X`;
    const stripe = ['sk', 'live', KEYS.AWS].join('_');
    const text = `${flutterwave}${stripe}> end`;
    expect(redact(text).text).toBe('[redacted:secret][redacted:secret]> end');
    // A session may take the two as one run of random characters, as it did.
    for (const [caller, mask] of MASKS) {
      expect(mask(text), caller).toMatch(/^(?:\[redacted:secret\]){1,2}> end$/);
    }
  });
});
