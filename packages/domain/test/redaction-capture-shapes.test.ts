import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// DEV-34294. The capture script that One Brain's own command takes over from masked eleven shapes
// that a source kept: its MaskTest names them. Every value is built at run time, so no whole secret
// sits in this file.

const word = ['Summer', '2026!'].join('');
const random = ['i579Xm', 'MhuG8yMh'].join('');
const google = ['ya29', `NXVUnRIgJ4_${random}`].join('.');

/** The text masked as a source is. A session is masked on its machine first: twice is as once. */
const tool = (text: string) => {
  const once = redact(text, { toolOutput: true }).text;
  if (text.length < 100_000) expect(redact(once, { toolOutput: true }).text).toBe(once);
  return once;
};
/** The text on its own, in a Claude Code record, and in a Codex tool's output, JSON in JSON. */
const places: ((text: string) => string)[] = [
  (text) => text,
  (text) => JSON.stringify({ type: 'user', message: { content: `line 1\n${text}\nline 3` } }),
  (text) => JSON.stringify({ payload: { output: JSON.stringify({ output: text }) } }),
];

describe('what the capture script masked and a source kept', () => {
  it.each([
    ['sshpass with -p behind another option', `sshpass -vp ${random} ssh box`, random],
    ['a password that starts with a dollar', `password=$${random}`, random],
    ['a word and a year in brackets', `password=${['Summer(', '2026)'].join('')}`, 'Summer('],
    ['a bearer token', `Authorization: Bearer ${google}`, random],
    ['a name read as a value', `mypassword is password was ${word}`, word],
    ['a URL in a URL', `http://localhost:8080/login?next=postgres://app:${random}@db/app`, random],
    ['a URL with no user', `see https://x.test/pull/115 and redis://:${random}@cache:6379`, random],
    ['a comparison', `if password == "${word}":`, word],
    ['a comparison of a key', `if (apiKey !== '${word}')`, word],
    ['a typed variable in Python', `password: str = "${word}"`, word],
    ['a typed variable in TypeScript', `smtp_password: string | undefined = '${word}';`, word],
    // Next to them.
    ['a typed field in camel case', `smtpPassword: string = '${word}'`, word],
    ['a short name with a type', `pw: str = "${word}"`, word],
    ['a password in a URL to one host', `postgres://app:${random}@db/app`, random],
    ['a slash in it', `postgres://app:ab/${random}@db/app`, random],
    ['a lone bearer token', `sent Bearer ${google} along`, random],
    ['two words before the digits', `password=$${['Zebra7', 'Lamp'].join('')}`, 'Zebra7'],
  ])('%s', (_name, text, secret) => {
    for (const place of places) {
      const line = place(text);
      const out = tool(line);
      expect(out, line).not.toContain(secret);
      expect(out).toContain('[redacted:secret]');
      if (line !== text) expect(() => JSON.parse(out)).not.toThrow();
    }
    expect(redact(text).text).toContain(secret); // a person's file or memory keeps it, as before
  });
});

describe('what stays, as it did', () => {
  it.each([
    ['a variable', 'password=$DB_PASSWORD password=$pw2 password=$user1_name password=$1'],
    ['a variable that says what it holds', 'password=$db1Password; pass=$oauth2Token'],
    ['a sized type', 'password: String(2000)\npassword VARCHAR(2000)\npassword=Varchar(2024)'],
    ['a call', 'password=randomString(2026), password = getPass(1999)'],
    ['code with types', 'password: str = os.environ["PW"]\npassword: Optional[str] = None'],
    ['a typed word', 'password: string = "required"; password: string = ""'],
    ['a label', 'passwordLabel: string = "field-2"; passwordType: string = "sha-256"'],
    ['comparisons', "password === ''; token === 'Bearer'; secret === 'none'; password !== other"],
    ['a placeholder', 'Authorization: Bearer YOUR_API_KEY, Authorization: Bearer <token>'],
    ['the word bearer', 'Bearer authentication is required; the bearer of-this-letter-is-entitled'],
    ['a port', 'http://localhost:8080/@scope/x and https://h:443/a?mail=me@x'],
    ['an image', `registry://alpine:3.19@sha256:${'0123abcd'.repeat(5)}`],
    ['words in a URL', 'postgres://postgres:postgres@localhost:5432/app, amqp://guest:guest@mq/'],
    ['references in a URL', `postgres://\${U}:\${P}@h/db postgres://u:$PW@h/db`],
    ['sshpass without a password', 'sshpass -e ssh box; sshpass -vf ~/.pw ssh -p 2222 box'],
    ['German', 'Das Passwort wurde am Montag geändert. Hauptstraße 12a, 10827 Berlin'],
    ['Romanian', 'Parola a fost schimbată ieri. Strada Eminescu nr. 12, ap. 14, 010513 București'],
  ])('%s', (_name, text) => {
    for (const place of places) expect(tool(place(text))).toBe(place(text));
  });
});

it('reads long hostile text in linear time', () => {
  for (const text of [
    'password is '.repeat(100_000),
    'password password: '.repeat(60_000),
    'password: str | '.repeat(70_000),
    'password == '.repeat(100_000),
    'bearer '.repeat(150_000),
    `Bearer ${'a1B2'.repeat(300_000)}`,
    '://a:'.repeat(200_000),
    `://${':'.repeat(1_000_000)}`,
    `sshpass ${'-v '.repeat(300_000)}`,
  ]) {
    const started = performance.now();
    tool(text);
    expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(15_000);
  }
}, 120_000);
