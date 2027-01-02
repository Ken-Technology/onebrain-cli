import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';
import { findPersonalData, ibanValid, luhn } from '../src/redaction/pii.ts';
import { cardCases } from './redaction/card-cases.ts';
import { encodedEmailCases } from './redaction/encoded-email-cases.ts';
import { ibanSsnCases } from './redaction/iban-ssn-cases.ts';

// Fake secrets are built from parts so no whole token sits in the source.
const stripe = ['sk', 'live', '51Habc123def456ghi789jkl'].join('_');
const aws = `AKIA${'Z7Q4M2LXVB3KWJ5N'}`;
const github = `ghp_${'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'}`;

describe('redact', () => {
  it('redacts the key from acceptance step 12', () => {
    expect(redact(`Deploy key is ${stripe}`)).toEqual({
      text: 'Deploy key is [redacted:secret]',
      found: { secret: 1 },
    });
  });
  it('catches a key followed by a comma or a full stop', () => {
    expect(redact(`Key ${stripe}, then more`).text).toBe('Key [redacted:secret], then more');
    expect(redact(`My key is ${stripe}.`).text).toBe('My key is [redacted:secret].');
  });
  it('redacts provider tokens and keeps what gitleaks allowlists', () => {
    expect(redact(`The AWS key ${aws} leaked`).text).toBe('The AWS key [redacted:secret] leaked');
    expect(redact('The AWS key AKIAIOSFODNN7EXAMPLE is in the docs').found).toEqual({});
    expect(redact(`token for CI: ${github}`)).toEqual({
      text: 'token for CI: [redacted:secret]',
      found: { secret: 1 },
    });
  });
  // DEV-32571, the checks before the release: a key of a known kind went through where a web address
  // goes on behind it, in typographic quotes, with a character of no width in it, and then beside
  // whatever else no key holds: it ends at any character that is none of a key's.
  it.each([
    ['before & in a web address', 'GET https://api.example.com/leads?key=KEY&page=2 fails'],
    ['before / in a web address', 'GET https://api.example.com/v1/KEY/leads fails'],
    ['before # in a web address', 'see https://example.com/setup?k=KEY#keys'],
    ['in German quotes', 'nimm „KEY“ dafür'],
    ['in English quotes', 'use “KEY” for it'],
    ['in French quotes', 'prends «KEY» ici'],
    ['in Japanese quotes', '「KEY」'],
    ['before a zero-width space', 'the key KEY\u200b fails'],
    ['as the user curl sends', 'curl https://api.example.com/v1/charges -u KEY: -d amount=100'],
    ['in Markdown bold', 'the key is **KEY** for now'],
    ['in a code tag', 'use <code>KEY</code> here'],
    ['in square brackets', 'the key [KEY] works'],
    ['before a question mark', 'is it KEY?'],
    ['before an exclamation mark', 'never share KEY!'],
    ['as the user of a web address', 'GET https://KEY:@api.example.com/v1/charges'],
    ['before a colon', 'KEY: the one for the import'],
    ['before a letter no key holds', 'la clé KEYé'],
  ])('masks a key %s', (_name, shape) => {
    const google = `AIza${'SyD4x9Qw3Er7Ty1Ui5Op2As8Df6Gh4Jk0Lz'}`;
    const npm = `npm_${'ab3de5fg7hj9kl1mn2pq4rs6tu8vw0xy2za4'}`;
    const huggingFace = `hf_${'qWzRxTnBvKmJhGfDsPlOiUyTrEwQaZxScV'}`;
    const databricks = `dapi${'9b2c1f0e7d6a5b4c3d2e1f0a9b8c7d6e'}`;
    for (const key of [stripe, google, npm, huggingFace, databricks]) {
      for (const rules of [{}, { toolOutput: true }]) {
        expect(redact(shape.replace('KEY', key), rules).text).not.toContain(key);
        expect(redact(shape.replace('KEY', key), rules).found).toEqual({ secret: 1 });
      }
    }
  });
  it.each([
    ['a zero-width space', '\u200b'],
    ['a zero-width joiner', '\u200d'],
    ['a word joiner', '\u2060'],
    ['a byte order mark', '\ufeff'],
    ['a soft hyphen', '\u00ad'],
    ['a zero-width space as JSON writes it', '\\u200b'],
  ])('masks a key with %s inside', (_name, character) => {
    const parted = `${stripe.slice(0, 14)}${character}${stripe.slice(14)}`;
    for (const rules of [{}, { toolOutput: true }]) {
      expect(redact(`Deploy key is ${parted} for now`, rules)).toEqual({
        text: 'Deploy key is [redacted:secret] for now',
        found: { secret: 1 },
      });
    }
  });
  it('redacts a generic key assignment but not prose about keys', () => {
    expect(redact('api_key = "Zx9Qw3Er7Ty1Ui5Op2As"').text).toBe('api_key = "[redacted:secret]"');
    expect(redact('the api key rotation is weekly').found).toEqual({});
    expect(redact('password: changeme').found).toEqual({});
  });
  it('redacts email addresses, phone numbers and card numbers', () => {
    expect(redact('Write to jane.doe+acme@example.co.uk today').text).toBe(
      'Write to [redacted:email] today',
    );
    expect(redact('Call +44 20 7946 0958 or (415) 555-0132.')).toEqual({
      text: 'Call [redacted:phone] or [redacted:phone].',
      found: { phone: 2 },
    });
    expect(redact('Card 4242 4242 4242 4242 on file').text).toBe('Card [redacted:card] on file');
    expect(redact('Order 4242 4242 4242 4241 shipped').found).toEqual({});
  });
  // Loop 52: an address right after a JSON escape was masked with the escape's letter as its first
  // character, which left a lone backslash (`\[redacted:email]`): the record was no longer JSON.
  it.each([
    ['\\n', '\n', 'nina'],
    ['\\r', '\r', 'rosa'],
    ['\\t', '\t', 'tom'],
    ['\\b', '\b', 'bob'],
    ['\\f', '\f', 'fred'],
    ['\\u00e9', 'é', 'anna'],
    ['\\u003c', '<', 'uma'],
    ['\\"', '"', 'nina'],
    ['\\\\', '\\', 'nina'],
    ['\\/', '/', 'nina'],
  ])(
    'masks the address after the JSON escape %s and keeps the escape, so the record stays JSON',
    (written, character, name) => {
      const line = `{"type":"user","message":{"content":"Mail${written}${name}@example.com${written}today"}}`;
      expect(JSON.parse(line).message.content).toBe(
        `Mail${character}${name}@example.com${character}today`,
      );
      const { text, found } = redact(line);
      expect(found).toEqual({ email: 1 });
      expect(text).not.toContain('@example.com');
      expect(JSON.parse(text).message.content).toBe(
        `Mail${character}[redacted:email]${character}today`,
      );
    },
  );

  it('masks an address in plain text whole, also one that starts with the letter of an escape', () => {
    expect(redact('Mail nina@example.com, fred@example.com or ufade@example.com today')).toEqual({
      text: 'Mail [redacted:email], [redacted:email] or [redacted:email] today',
      found: { email: 3 },
    });
    // A line break written as an escape before the at sign leaves no address.
    expect(redact('{"note":"Write to\\n@example.com"}')).toEqual({
      text: '{"note":"Write to\\n@example.com"}',
      found: {},
    });
  });

  it('checks card numbers with Luhn', () => {
    expect(luhn('4242424242424242')).toBe(true);
    expect(luhn('378282246310005')).toBe(true);
    expect(luhn('4242424242424241')).toBe(false);
  });
  it('leaves ordinary text alone', () => {
    const text =
      'Version 1.2.3 shipped on 2026-11-13 with 42 users. Call extension 1234. Price 1,234,567.89 USD.';
    expect(redact(text)).toEqual({ text, found: {} });
  });
  it('counts each kind, and finds nothing in its own output', () => {
    const first = redact(
      `Key ${stripe} and ${aws} were pasted; mail jane@example.com or card 4242-4242-4242-4242 today`,
    );
    expect(first).toEqual({
      text: 'Key [redacted:secret] and [redacted:secret] were pasted; mail [redacted:email] or card [redacted:card] today',
      found: { secret: 2, email: 1, card: 1 },
    });
    expect(redact(first.text)).toEqual({ text: first.text, found: {} });
  });
  it('redacts 200 KB of mixed text in under 2 seconds', () => {
    const block = `Meeting notes: the api key rotation is weekly, mail ops@example.com. secret token auth access ${'lorem ipsum '.repeat(20)}\n`;
    const text = block.repeat(Math.ceil(200_000 / block.length));
    const started = performance.now();
    const { found } = redact(text);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(found).toEqual({ email: text.split('ops@example.com').length - 1 });
  });
});

describe('a card number is masked only where it stands alone', () => {
  it.each(cardCases)('%s', (_name, input, text) => {
    // One card for each mask the row expects.
    const card = text.split('[redacted:card]').length - 1;
    expect(redact(input)).toEqual({ text, found: card === 0 ? {} : { card } });
  });
  it('stays linear beside long runs of underscores', () => {
    const run = '_'.repeat(400_000);
    const text = `${run}4242424242424242${run}x ${run}2 ${run}`;
    const started = performance.now();
    expect(findPersonalData(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// DEV-14302. gitleaks' LinkedIn rules read `,` and `:` as an assignment and take 14 (client ID) or
// 16 (client secret) letters or digits, so a word of that length after "LinkedIn" in prose was
// masked. translate-gitleaks.py now allowlists a value that is a word as prose writes it.
describe('the LinkedIn rules', () => {
  it.each([
    'Notes on outbound, from the people sending it. Guides, teardowns and founder notes on cold email, LinkedIn, deliverability and pipeline.',
    'LinkedIn: deliverability.',
    'Outbound on LinkedIn, Deliverability first',
    'LINKEDIN, DELIVERABILITY AND PIPELINE',
    'Hiring on LinkedIn, responsibilities included',
  ])('leaves prose as written: %s', (text) => {
    expect(redact(text)).toEqual({ text, found: {} });
  });

  it('still masks a client ID or secret with a digit or mixed-case letters', () => {
    // Built from parts, as the other fake values here.
    const id = ['86gqk2', 'l3ab9xzt'].join('');
    const secret = ['Wk7pZrTx', 'LmNb2cYd'].join('');
    const letters = ['WkQpZrTx', 'LmNbVcYd'].join('');
    expect(redact(`LINKEDIN_CLIENT_ID=${id}`).text).toBe('LINKEDIN_CLIENT_ID=[redacted:secret]');
    expect(redact(`linkedin_client_id: "${id.toUpperCase()}"`).text).toBe(
      'linkedin_client_id: "[redacted:secret]"',
    );
    expect(redact(`setenv("LINKEDIN_CLIENT_ID", "${id}")`).text).toBe(
      'setenv("LINKEDIN_CLIENT_ID", "[redacted:secret]")',
    );
    expect(redact(`My LinkedIn client id: ${id}.`).text).toBe(
      'My LinkedIn client id: [redacted:secret].',
    );
    expect(redact(`linkedin.clientSecret = '${secret}'`).text).toBe(
      "linkedin.clientSecret = '[redacted:secret]'",
    );
    expect(redact(`LINKEDIN_CLIENT_SECRET=${letters}`).text).toBe(
      'LINKEDIN_CLIENT_SECRET=[redacted:secret]',
    );
  });

  it('masks every random value of the rules with a digit in it', () => {
    // gitleaks tests these rules on random letters and digits. About 1 such client ID in 100 has
    // no digit, and with its letters in one case it reads as a word: that one is kept.
    // mulberry32, seeded, as redaction-scan.test.ts: a failure repeats.
    let state = 14302;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const value = (length: number) => {
      for (;;) {
        const v = Array.from({ length }, () => ALNUM[Math.floor(next() * ALNUM.length)]).join('');
        if (/\d/.test(v)) return v;
      }
    };
    for (let i = 0; i < 200; i++) {
      const v = value(i % 2 === 0 ? 14 : 16);
      for (const text of [
        `linkedin_client_id = "${v}"`,
        `LINKEDIN_SECRET=${v.toUpperCase()}`,
        `linkedInKey: '${v}'`,
      ]) {
        const { text: out, found } = redact(text);
        expect(out, text).not.toContain(v.slice(0, 10));
        expect(found, text).toEqual({ secret: 1 });
      }
    }
  });
});

describe('IBANs and US Social Security numbers', () => {
  it('checks an IBAN with mod 97', () => {
    expect(ibanValid('DE89 3704 0044 0532 0130 00')).toBe(true);
    expect(ibanValid('GB82WEST12345698765432')).toBe(true);
    expect(ibanValid('DE89 3704 0044 0532 0130 01')).toBe(false);
    expect(ibanValid('NO93 8601 1117 94')).toBe(false); // 14 characters
    // No-break spaces between groups are left out as spaces are.
    expect(ibanValid('DE89 3704 0044 0532 0130 00')).toBe(true);
    expect(ibanValid('DE89 3704 0044 0532 0130 00')).toBe(true);
  });
  it.each(ibanSsnCases)('%s', (_name, input, text) => {
    // One of each kind for each mask the row expects.
    const iban = text.split('[redacted:iban]').length - 1;
    const ssn = text.split('[redacted:ssn]').length - 1;
    const found = { ...(iban > 0 ? { iban } : {}), ...(ssn > 0 ? { ssn } : {}) };
    expect(redact(input)).toEqual({ text, found });
  });
  it('stays linear beside long runs of underscores around an SSN', () => {
    const run = '_'.repeat(400_000);
    const text = `x${run}123-45-6789${run}x ${run}123-45-6789${run}-`;
    const started = performance.now();
    expect(findPersonalData(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it('masks every kind of personal data in one text', () => {
    expect(
      redact(
        'mail jane@example.com, card 4242 4242 4242 4242, IBAN DE89370400440532013000, SSN 123-45-6789',
      ),
    ).toEqual({
      text: 'mail [redacted:email], card [redacted:card], IBAN [redacted:iban], SSN [redacted:ssn]',
      found: { email: 1, card: 1, iban: 1, ssn: 1 },
    });
  });
});

// DEV-19194: an address whose at sign a URL wrote as %40 (or %2540) went through unmasked, in a
// page's ref on the Mac and on the server, and in text.
describe('an email address with a percent-encoded at sign is masked', () => {
  it.each(encodedEmailCases)('%s', (_name, input, text) => {
    const email = text.split('[redacted:email]').length - 1;
    expect(redact(input)).toEqual({ text, found: email === 0 ? {} : { email } });
  });
  it('gives a page the same ref each time, and the server keeps the ref the Mac masked', () => {
    const ref = 'page:https://app.example.com/x?user=ada%40northwind.example&tab=2';
    const masked = redact(ref);
    expect(redact(ref)).toEqual(masked);
    expect(redact(masked.text)).toEqual({ text: masked.text, found: {} });
  });
  it('stays linear over a long run of encoded at signs with no host', () => {
    const text = `${'a%40'.repeat(100_000)}a ${'a%2525'.repeat(50_000)}40b.c`;
    const started = performance.now();
    expect(findPersonalData(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
