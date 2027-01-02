import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findAddressSecrets } from '../../sdk/src/redaction/addresses.ts';
import { findSecrets, keywordsIn, ruleFile } from '../../sdk/src/redaction/detector.ts';
import { findOwnKeys } from '../../sdk/src/redaction/own-keys.ts';
import { findPersonalData } from '../../sdk/src/redaction/pii.ts';
import { findStatedSecrets } from '../../sdk/src/redaction/statements.ts';
import { findToolOutputSecrets } from '../../sdk/src/redaction/tool-output.ts';
import { redact } from '../src/redaction/index.ts';

// DEV-34294: `password for` and a long run of blanks took four times as long for each doubling, 24
// seconds for 16,000 of them, and the sender sends nothing else meanwhile. A rule does that when two
// of its gaps can share one run. So every rule reads a long run of each character that a rule
// repeats, in the place of each gap of a phrase the rule takes. Such a run takes a few milliseconds
// when the time grows in step with its length, and seconds when it grows with its square.
const RUN = 40_000;
const LIMIT_MS = 500;
const runs: [string, string][] = [
  ['blanks', ' '],
  ['tabs', '\t'],
  ['line breaks', '\n'],
  ['double quotes', '"'],
  ['single quotes', "'"],
  ['dots', '.'],
  ['letters', 'a'],
  ['digits', '7'],
  ['equals signs', '='],
];

// Made up. In a phrase `?` is the first one and `#` the second.
const TYPED = ['Abc1', 'xyz'].join('!');
const MACHINE = ['aB3dE5gH7j', 'K9mN1pQ3sT'].join('');
const fill = (phrase: string) => phrase.replaceAll('?', TYPED).replaceAll('#', MACHINE);

/** For each rule of tool-output.ts and statements.ts a phrase it takes, with a blank at each gap. */
const phrases = [
  // Sentences
  'password for the box : ?',
  'the password is ?',
  'pw is a&b1',
  'pwd ? works',
  'root pass a is ?',
  'password for a \u0000 \n ?', // a question mark, below
  'changed the root password for a to ?',
  'try ? as the sudo password',
  'mit dem passwort ? an',
  'das passwort wurde auf ? geändert',
  'am schimbat din nou parola a în ?',
  'he cambiado la contraseña a por ?',
  'nimm ? als passwort',
  'zugangsdaten a : admin / ?',
  'datele de logare : admin / ?',
  'use admin / ? to log in',
  'log in to a as deploy with ?',
  'melde dich als deploy mit ?',
  'the a secret for a is now : ?',
  'geheimnis ist : ?',
  'key a a : #',
  'passphrase a : correct horse battery staple',
  'password for root is now : ?',
  'pw for root was set to : ?',
  'password for a b : ?',
  "password for a 'b': ?",
  'pwd for a b: ?',
  'password set : ?',
  'new password ?',
  'use ? as the root password .',
  'log in with admin / ?',
  'passwords : ? , ? and ?',
  'pw is now : ?',
  'admin pw ?',
  'admin password ?',
  'parola pentru root este acum : ?',
  // Names, code and configs
  'password : ?',
  'pw : ?',
  'password : str | None = "?"',
  'password = Summer(2024)',
  'if password == "?"',
  'export DB_PASS=abcdefg \n',
  'API_KEY: | \n ?',
  '"username" : "a" , "value" : "?"',
  'https://a:?@h',
  'authorization : bearer #',
  'authorization : basic YWJjOmRlZg==',
  'cookie : a=#',
  '"\n" h:5432:db:u:?',
  'AUTH a ?',
  'a:?@tcp(h)',
  `${'ak'}_#`,
  '-----BEGIN PRIVATE KEY----- \n AAAAAAAAAAAAAAAAAAAAAAAA \n',
  `${'gh'}p_AAAAAAAAAAAAAAAAAA \n BBBBBBBBBBBBBBBBBB`,
  "define ( 'DB_PASSWORD' , '?' );",
  '<db.password a="b" > ? </db.password>',
  'otpauth://totp/a\u0000issuer=a&secret=ABCDEFGH234567 ',
  // Tables
  'Key  Value \n---  ----- \napi_token  ? \nregion  a \n',
  '| root password | ? |',
  '| Creds | root / ? |',
  '| Host | Password |\n | --- | --- |\n | a | ? |\n',
  'Host | Password \n --- | --- \n a | ? \n',
  // Commands
  'sshpass -v -p ?',
  'mysql -u root -p?',
  'docker -H tcp login -u ci -p ?',
  'curl -s -u a:?',
  'curl a -b a=b',
  'a --cookie a=b',
  'a --db-password ?',
  'printf ? | sudo -u a -S b',
  'sudo -k -S <<< ?',
  'printf ? | docker login --password-stdin',
  'passwd --stdin a <<< ?',
  'sudo -S a << EOF \n ? \n',
  'ldapsearch -x -w ?',
  'mongosh a -p ?',
  'net user a ?',
  'ipmitool a -P ?',
  'openssl passwd -salt a -6 ?',
  'xfreerdp a /p:?',
  'net use a /user:a ?',
  'net use Z: \\\\h\\s ? /user:a',
  'http -v -a a:?',
  'rabbitmqctl -n a add_user a ?',
  'redis-cli -h a AUTH ?',
  "identified by '?'",
  'ConvertTo-SecureString -AsPlainText -Force -String ?',
  "'?' | ConvertTo-SecureString -AsPlainText",
  'expect -re "password" ; send -- "?"',
  'openssl a -passin pass:?',
  'smbclient -L h -U a%?',
  'printf a:? | sudo -E chpasswd',
  'htpasswd -b -c a b ?',
  'gh secret set A --body ?',
  'printf ? | gh secret set A',
  'cqlsh a -p ?',
  'sqlplus a b/?@h',
].map((phrase) => fill(phrase).replaceAll('\u0000', '?'));

/** The texts with a run in the place of each gap of a phrase, in front of it and behind it. */
function* withRun(phrase: string, character: string): Generator<string> {
  const parts = phrase.split(/ +/);
  const run = character.repeat(RUN);
  for (let gap = 0; gap <= parts.length; gap++) {
    yield `${parts.slice(0, gap).join(' ')}${run}${parts.slice(gap).join(' ')}`;
  }
}

/** The texts a search reads too slowly. One that was, is read twice more: the machine may be busy. */
function slow(texts: Iterable<string>, search: (text: string) => unknown): string[] {
  const found: string[] = [];
  for (const text of texts) {
    if (found.length === 3) break;
    const ms = () => {
      const from = performance.now();
      search(text);
      return performance.now() - from;
    };
    if (ms() < LIMIT_MS || ms() < LIMIT_MS || ms() < LIMIT_MS) continue;
    found.push(text.replace(/([\s\S])\1{99,}/g, (run, one) => `<${run.length} x ${one}>`));
  }
  return found;
}

/**
 * The rules the two files look for, by name. Without RUNS, which reads no text, and without the two on
 * what a command prints of a variable or of 1Password: some guards refuse to write such a
 * command. Those two have no two gaps next to each other.
 */
function rulesInSource(): string[] {
  const names = ['tool-output.ts', 'statements.ts'].flatMap((file) => {
    const url = new URL(`../../sdk/src/redaction/${file}`, import.meta.url);
    const uses = /(?:matchAll|takes|each)\(\s*([A-Z][A-Z_]+)|withInner\(text, ([A-Z_]+)/g;
    return [...readFileSync(url, 'utf8').matchAll(uses)].map((m) => m[1] ?? m[2] ?? '');
  });
  const left = ['RUNS', 'ECHOED', 'OP_READ'];
  return [...new Set(names)].filter((name) => !left.includes(name));
}

const inOutput = (text: string) => [...findToolOutputSecrets(text), ...findStatedSecrets(text)];

describe('a long run of one character is read in step with its length', () => {
  afterEach(() => vi.restoreAllMocks());

  it('has a phrase for each rule that runs', () => {
    const rules = new Map<string, RegExp>();
    const matchAll = String.prototype.matchAll;
    vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, rule) {
      if (rule instanceof RegExp) rules.set(rule.source, rule);
      return matchAll.call(this, rule as RegExp);
    });
    for (const phrase of phrases) inOutput(phrase);
    vi.restoreAllMocks();
    const unread = [...rules.values()].filter(
      ({ source, flags }) => !phrases.some((phrase) => new RegExp(source, flags).test(phrase)),
    );
    expect(unread.map(({ source }) => source)).toEqual([]);
    expect(rules.size).toBe(rulesInSource().length);
  });

  it.each(runs)('%s, in a sentence, a command, a table and a config', (_name, character) => {
    const texts = function* () {
      for (const phrase of phrases) yield* withRun(phrase, character);
    };
    expect(slow(texts(), inOutput)).toEqual([]);
  });

  it.each(runs)('%s, after each keyword of the gitleaks rules', (_name, character) => {
    const keywords = [...new Set(ruleFile.rules.flatMap((rule) => rule.keywords))];
    const run = character.repeat(RUN);
    const texts = keywords.flatMap((word) => [`${word}${run}`, `${word} = ${run}`]);
    expect(slow(texts, (text) => findSecrets(text, [], keywordsIn(text)))).toEqual([]);
  });

  it.each(runs)('%s, in an address, a number and a key', (_name, character) => {
    const starts = ['a@b.example', 'https://a:b@h', '+49 151 1234', '4242 4242 4242 4242'];
    const more = ['DE89 3704 0044 0532', '078-05 -1120', `${'ob'}_abc _def`, 'git@ b.example:c/d'];
    const texts = function* () {
      for (const start of [...starts, ...more]) yield* withRun(start, character);
    };
    const search = (text: string) => [
      ...findPersonalData(text),
      ...findAddressSecrets(text),
      ...findOwnKeys(text),
    ];
    expect(slow(texts(), search)).toEqual([]);
  });

  it.each(['password for', 'pw for', 'log in', 'Zugangsdaten', '| Password |\\n| --- |\\n| a |'])(
    'in a record: %s',
    (start) => {
      const records = ['\\n', '\\t', '\\"', '\\\\', '\\u001b[m', '\\u001b[', '\\t[1', ' '].map(
        (written) => `{"content":"${start}${written.repeat(RUN / written.length)}is x"}`,
      );
      expect(slow(records, (text) => redact(text, { toolOutput: true }))).toEqual([]);
    },
  );
});
