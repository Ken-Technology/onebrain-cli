import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// DEV-34294, the check of what a captured session's masking let through: terminal colours inside a
// secret, passwords said in a sentence (English, German, Romanian; Spanish with DEV-32571), and the
// shapes statements.ts lists. Every secret is made up and built at run time from a seeded generator.

/** mulberry32, as redaction-leftovers.test.ts: a small generator with a fixed seed. */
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
const next = random(342942);
const pick = (from: string, length: number) =>
  Array.from({ length }, () => from[Math.floor(next() * from.length)]).join('');
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const HEXES = `${DIGITS}abcdef`;
const BASE32 = `${UPPER}IO234567`;
const alnum = (length: number) => pick(LOWER + UPPER + DIGITS, length);
/** As a person makes one up: a word, a symbol, a number. */
const typed = (symbol = '#') => `${pick(UPPER, 1)}${pick(LOWER, 6)}${symbol}${pick(DIGITS, 2)}`;
/** 20 characters in both cases that change with a digit every three, as a key's do. */
const machine = () =>
  Array.from({ length: 7 }, () => pick(UPPER, 1) + pick(LOWER, 1) + pick(DIGITS, 1))
    .join('')
    .slice(0, 20);

type Form = [string, (text: string) => string, (sent: string) => string];
const forms: Form[] = [
  ['as text', (text) => text, (sent) => sent],
  [
    'in a Claude Code record',
    (text) =>
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: text }] },
      }),
    (sent) => JSON.parse(sent).message.content[0].content,
  ],
  [
    "in a Codex tool's output",
    (text) =>
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call_output', output: JSON.stringify({ output: text }) },
      }),
    (sent) => JSON.parse(JSON.parse(sent).payload.output).output,
  ],
];

/** What goes up of a text, in each form. Masking it again, as the server does, changes nothing. */
function sentIn([, wrap, open]: Form, text: string): string {
  const once = redact(wrap(text), { toolOutput: true }).text;
  expect(redact(once, { toolOutput: true }).text).toBe(once);
  return open(once);
}
const MASK = '[redacted:secret]';

/** Each shape with its `?` a secret: the secret goes and the rest stays. */
const shapes: [string, () => string][] = [
  // English
  ['Password for staging = ?', typed],
  ["it's the same pw as before: ?", typed],
  ['the root pass for the box is ?', typed],
  ['pwd ? works for the admin panel', typed],
  ['use admin / ? to log in', () => typed('&')],
  ['log in as deploy with ?', () => typed('!')],
  ['try ? as the sudo password', () => typed('!')],
  ['the secret is ?, do not share it', typed],
  ['our staging secret for the webhook is ?', typed],
  ['the password is ?', () => typed('&')],
  ['changed the password to ? yesterday', typed],
  ['set the root password on host-a to ?', typed],
  ['What is the admin password?\n?'.replace('?\n?', '\u0000\n?'), typed],
  ['pagerduty token ?', machine],
  ['the key for the mail service is ?', machine],
  ['passphrase for the key: ?', () => 'correct horse battery staple 9'],
  ['BACKUP_PASSPHRASE=?', () => 'seven purple kites 42'],
  ['the password I set on web-1 is ?', typed],
  ["the root password that we've used there since May was ?, I think", typed],
  ['The password you need for the box: `?`', typed],
  // A label in Markdown's bold, italics or backticks, with the colon in them or behind them
  ...['**pw:** ?', '**pw**: ?', '`pw:` ?', '`pw`: ?', '__pw:__ ?', '__pw__: ?', '*pwd:* ?'].map(
    (shape): [string, () => string] => [shape, typed],
  ),
  ['- **DB pass:** `?`\n- port 5432', typed],
  ['**pw:** **?**', typed],
  ['`password`: ?', typed],
  ['`password:` ?', typed],
  ['*Password*: ?', typed],
  // German
  ['Zugangsdaten: admin / ?', typed],
  ['nimm als Passwort ?', typed],
  ['nimm ? als Passwort', typed],
  ['Benutzername root, Passwort ?', () => typed('&')],
  ['das PW ist ?', () => typed('!')],
  ['Das Kennwort wurde auf ? geändert', typed],
  ['habe das PW auf ? gesetzt', typed],
  ['Passwort für die Datenbank: ?', () => typed('$')],
  ['melde dich mit dem Passwort ? an', typed],
  ['melde dich als deploy mit ? an', typed],
  ['der API-Schlüssel lautet ?', machine],
  ['Geheimnis: ?', () => typed('&')],
  ['Das Passwort heißt ?', typed],
  // Romanian
  ['folosește parola ?', typed],
  ['utilizator admin, parolă ?', () => typed('')],
  ['cheia API este ?', machine],
  ['datele de logare: admin / ?', typed],
  ['am schimbat parola în ?', typed],
  ['parola a fost schimbată în ?', typed],
  ['intră cu parola ?', typed],
  ['folosește ? ca parolă', typed],
  ['parola de la wifi: ?', () => `${pick(LOWER, 5)}-${pick(LOWER, 6)}-12`],
  ['secretul este ?', typed],
  ['intră ca deploy cu ?', typed],
  ['parola nouă ?', typed],
  ['parola pe care am pus-o pe web-1 este ?', typed],
  // Spanish
  ['la contraseña de la base de datos de staging es ?', typed],
  ['cambié la contraseña a ?', typed],
  ['la contraseña se cambió a ?', typed],
  ['usa ? como contraseña', typed],
  ['entra como deploy con ?', typed],
  ['el secreto es ?', typed],
  // What a command prints, configs and commands
  ['$ echo $DEPLOY_SECRET\n?\n$ ls', machine],
  ['$ printenv ADMIN_PW\n?', typed],
  ['$ op read "op://Vault/db admin/password"\n?', typed],
  ['DB_PASS=?', () => pick(LOWER, 7)],
  ['env:\n  WEBHOOK_SIGNING_KEY: >-\n    ?\n  PORT: 80', () => machine()],
  ['{"type":"basic","username":"svc","value":"?"}', typed],
  ['   9  | DB_PASS | ? |', () => typed('.')],
  ['gh secret set DEPLOY_TOKEN --body ?', () => alnum(22)],
  ["echo '?' | gh secret set DEPLOY_TOKEN", () => alnum(22)],
  ['cqlsh cass1 -u cassandra -p ?', () => alnum(18)],
  ['sqlplus system/?@//ora1.example.com:1521/XEPDB1', () => alnum(14)],
  ['app:?@tcp(db.internal:3306)/shop?parseTime=true'.replace('p?p', 'p\u0000p'), () => alnum(19)],
  ['the composio one is ? (from the vault)', () => `${'ak'}_${machine()}`],
  ["define('DB_PASSWORD', '?');", typed],
  ['define( "SMTP_PASS", "?" );', () => pick(LOWER + DIGITS, 9)],
  ["define('AUTH_KEY',         '?');", () => `${machine()}|${machine()} ${machine()}`],
  ['<server><username>ci</username><password>?</password></server>', typed],
  ['<db.password>\n    ?\n  </db.password>', typed],
  [
    'otpauth://totp/Acme:admin?secret=?&issuer=Acme'.replace('n?s', 'n\u0000s'),
    () => pick(BASE32, 16),
  ],
  ['otpauth-migration://offline?data=?'.replace('e?d', 'e\u0000d'), () => `${alnum(20)}%3D`],
];
const vault = (rows: string) => `$ vault kv get secret/prod/api\n====== Data ======\n${rows}\n$ ls`;

describe('the shapes the check found are masked', () => {
  describe.each(forms)('%s', (...form) => {
    it.each(shapes)('%s', (shape, make) => {
      const value = make();
      const put = (what: string) => shape.replace('?', () => what).replace('\u0000', '?');
      expect(sentIn(form, put(value))).toBe(put(MASK));
    });
  });
});

describe('what parts a secret does not hide it', () => {
  const E = '\u001b';
  describe.each(forms)('%s', (...form) => {
    it("masks a value whose name a terminal's colours part, and keeps the colours", () => {
      const text = (value: string) =>
        `${E}[35m.env${E}[m:DB_${E}[01;31m${E}[KPASSWORD${E}[m${E}[K=${value}\n${E}[32mok${E}[0m`;
      expect(sentIn(form, text(typed('')))).toBe(text(MASK));
    });

    it('masks a value that is coloured in its middle', () => {
      const [first, second] = [alnum(18), alnum(18)];
      const token = `${'gh'}p_${first}${E}[1m${second}`;
      expect(sentIn(form, `using ${token}${E}[0m now`)).toBe(`using ${MASK}${E}[0m now`);
    });

    it.each([
      ['tput sgr0', `${E}(B${E}[mDB_${E}(B${E}[mPASSWORD${E}(B${E}[m=?${E}(B${E}[m`],
      ['a cursor that moves', `${E}[?25lroot ${E}[2Kpass${E}[1Gword${E}[?25h: ?${E}[0J`],
      ['colours of 24 bits', `${E}[38;2;255;0;10mDB_PASS${E}[48:5:12mWORD${E}[!p=?`],
      ['a cursor that asks and is moved back', `api pass${E}[Aword${E}[6n${E}[2 q: ?`],
    ])('masks a value whose name other codes part, and keeps them: %s', (_name, shape) => {
      const text = (value: string) => `first\n${shape.replace(/\?(?!25)/, value)}\nlast`;
      expect(sentIn(form, text(typed('')))).toBe(text(MASK));
    });

    it("masks what is in the table of a vault's secret, and leaves what is none", () => {
      const rows = (one: string, two: string, three: string) =>
        vault(
          [
            'Key                 Value',
            '---                 -----',
            `api_token           ${one}`,
            'region              eu-central-1',
            'username            svc-app',
            `password            ${two}`,
            `stripe              ${three}`,
            'token_duration      768h',
            'version             12',
          ].join('\n'),
        );
      const word = pick(LOWER, 9);
      expect(sentIn(form, rows(alnum(22), word, typed()))).toBe(rows(MASK, MASK, MASK));
    });

    it('masks a token in two string literals that are added up', () => {
      const text = `const t = "${'gh'}p_${alnum(18)}" + "${alnum(18)}";`;
      expect(sentIn(form, text)).toBe(`const t = "${MASK}";`);
    });

    it('masks a token that a shell line continuation parts', () => {
      const text = `deploy --with ${'gh'}p_${alnum(18)}\\\n${alnum(18)}\necho done`;
      expect(sentIn(form, text)).toBe(`deploy --with ${MASK}\necho done`);
    });

    it.each([
      ['a GitHub token', () => [`${'gh'}p_${alnum(16)}`, alnum(20)]],
      ['an AWS key id with a hyphen', () => [`${'AK'}IA${pick(UPPER, 6)}-`, pick(UPPER, 10)]],
      [
        'a Slack token',
        () => [
          `${'xo'}xb-${pick(DIGITS, 11)}-${pick(DIGITS, 5)}`,
          `${pick(DIGITS, 7)}-${alnum(24)}`,
        ],
      ],
      ['a Stripe key', () => [`${'sk'}_live_${alnum(14)}`, alnum(18)]],
      ['a Google key', () => [`${'AI'}za${alnum(16)}`, alnum(19)]],
      // DEV-32571: One Brain's own key, and the kinds of 64 characters or more that had no line
      ["One Brain's own key", () => [`${'ob'}_${alnum(12)}_${alnum(9)}`, alnum(23)]],
      ['an Anthropic admin key', () => [`${'sk'}-ant-admin01-${alnum(85)}`, `${alnum(8)}AA`]],
      ['a DigitalOcean token', () => [`${'do'}p_v1_${pick(HEXES, 40)}`, pick(HEXES, 24)]],
      ['a Sentry token', () => [`${'sn'}tryu_${pick(HEXES, 40)}`, pick(HEXES, 24)]],
      ['a Brevo key', () => [`${'xk'}eysib-${pick(HEXES, 64)}-`, alnum(16)]],
      ['a ReadMe token', () => [`${'rd'}me_${pick(LOWER, 40)}`, pick(LOWER, 30)]],
      ['a Heroku key', () => [`${'HR'}KU-AA${alnum(30)}`, alnum(28)]],
      ['a Postman token', () => [`${'PM'}AK-${pick(HEXES, 24)}-`, pick(HEXES, 34)]],
    ] as [string, () => [string, string]][])('masks %s that a line break parts', (_name, make) => {
      const [first, second] = make();
      const sent = sentIn(form, `it is ${first}\n${second}\nnext line`);
      expect(sent).toBe(`it is ${MASK}\n${MASK}\nnext line`);
    });

    it('masks the lines of a private key whose end is cut off', () => {
      const text = (a: string, b: string) =>
        `-----BEGIN EC PRIVATE KEY-----\n${a}\n${b}\nsays head`;
      const sent = sentIn(form, text(alnum(64), alnum(30)));
      expect(sent).toMatch(
        /^-----BEGIN EC PRIVATE KEY-----\s*(?:\[redacted:secret\]\s*)+\nsays head$/,
      );
    });
  });

  it('leaves two parts that add up to no token', () => {
    const text = `it is ${'gh'}p_${'a'.repeat(6)}\nREADME.md and more`;
    expect(redact(text, { toolOutput: true }).text).toBe(text);
  });

  it.each(['Then we deploy', '2. deploy', 'OK'])(
    'leaves the line after a Stripe key: %s',
    (line) => {
      const text = (key: string) => `it is ${key}\n${line}`;
      const sent = redact(text(`${'sk'}_live_${alnum(24)}`), { toolOutput: true }).text;
      expect(sent).toBe(text(MASK));
    },
  );
});

describe('ordinary text beside those shapes stays', () => {
  it.each([
    'the password for the box is in 1Password',
    'the password is wrong',
    'the password I set is not accepted',
    'the password I set on web-1 is case-sensitive',
    'the password you entered is SHA-256 hashed',
    'the password I set is wrong and the branch is feature-2b',
    'the password I set was rejected. The branch is feature-2b',
    'the password hash I stored is sha256:0f1e2d',
    '**pw:** see 1Password',
    '**Pass:** DEV-123',
    '`password`: min. 8 characters',
    '`password` is required',
    '`pwd`: /srv/app-2',
    '`pwd` prints the folder: /srv/app-2',
    'the secret is base64-encoded',
    'the secret is v2 of the schema',
    'the secret is DB_PASSWORD_2',
    'the secret is out: v2.4.1 ships on 2026-12-24',
    'the secret for the webhook is rotated every 30d',
    'changed the password hashing to argon2id',
    'changed the password policy to 12-char minimum',
    'set the password column to varchar(255)',
    'use sha256 as the password hash',
    'log in as admin with GitHub',
    'log in as deploy with id_ed25519',
    'sign in as admin with OAuth2',
    'logged in as deploy with uid=1001',
    'use left/right to log in',
    'pwd /srv/app-2',
    'pwd prints the cwd: /mnt/data/x-1',
    'password in settings.py:42',
    'password at rest: AES-256-GCM',
    'the key is primary_key_2',
    'the token is a JWT signed with RS256',
    'token count for claude-opus-4-5-20251101: 1200',
    'the key AccountSettingsV2Provider is missing',
    'API key prefix: ob_live',
    'Passwort zurücksetzen',
    'Passwort 2x eingeben',
    'Passwort muss min. 8 Zeichen haben',
    'das Passwort wurde am 12.12.2026 geändert',
    'das Kennwort wird auf SHA-256 gesetzt',
    'Passwort für die Datenbank: siehe 1Password',
    'Geheimnis: niemand weiß es',
    'der Schlüssel liegt unter der Matte',
    'parola a fost schimbată în baza de date',
    'parola pentru wifi: întreabă-l pe Andrei',
    'am schimbat parola la router',
    'datele de logare: vezi 1Password',
    'secretul este răbdarea',
    'intră ca admin cu GitHub',
    'parola nouă trebuie confirmată',
    'cambia la contraseña a menudo',
    'la contraseña se cambió a mano',
    'usa GitHub como proveedor de contraseña',
    'entra como admin con GitHub',
    'el secreto es la paciencia',
    'passphrase: at least four words',
    'passphrase for the key: ask Alex in the morning',
    'recovery phrase: write it down on paper and keep it safe',
    'What is the admin password?\nIt is in the vault.',
    'echo $DB_PASSWORD\n$ ls -la',
    'echo $TOKEN\nundefined',
    'op read "op://Vault/db/username"\nsvc-app1',
    'cache_key: >-\n    node-modules-20',
    'DB_PASS=required',
    'DB_PASS=changeme',
    'gh secret set DEPLOY_TOKEN --body "$TOKEN"',
    'sqlplus user/password@db',
    'user:password@tcp(db:3306)/shop',
    '| 12 | docs-pass | #675 |',
    '| first_pass | 12ms | ok |',
    "const s = 'foo' + 'bar';",
    '\u001b[32mpassword\u001b[0m: \u001b[1mrequired\u001b[0m',
    "define('DB_PASSWORD', getenv('DB_PASSWORD'));",
    "define('AUTH_KEY', 'put your unique phrase here');",
    "define('CACHE_KEY', 'user-list');",
    '<password>\x24{env.DB_PASSWORD}</password>',
    '<label>Password</label><password>required</password>',
    'otpauth://totp/Acme:admin?issuer=Acme',
    'Key      Value\n---      -----\nregion   eu-central-1\nhost     db.internal',
    '\t[ERROR] password\t[Host] reset\t(Beta) [main]',
    `\u001b[2Kstep 3 of 7\u001b[1G\u001b(Bpassword reset mail sent`,
  ])('%s', (text) => {
    for (const form of forms) expect(sentIn(form, text)).toBe(text);
  });
});

// Each repeats a start that a rule reads on from. Every search is linear, so 300,000 characters take
// well under a second; one that reads the rest again from each start takes minutes.
it.each([
  'password for a b c d e ',
  'password I a b c d e f g h ',
  '**pw:** ',
  '`password`: ',
  'set a b c d password for a b c d to ',
  'use "a" as ',
  'nimm aaaa als a b ',
  'passwort a b c d e auf ',
  'schimbat parola a b c d ',
  'cambiado la contraseña a b c d ',
  'la contraseña a b c d e f g h ',
  'entra como a ',
  'the a b secret for a b c d ',
  'key a b c d ',
  'passphrase a b c d e ',
  'passphrase: a b c ',
  'echo $A_A_A_A_A_A_TOKEN ',
  'a_a_a_a_a_a_key: |\n ',
  'sqlplus a/',
  'cqlsh "a" -',
  'a:a',
  'xoxb-1-',
  '\u001b[31m',
  '"a" + ',
  '\\\n',
])('reads many of %j in linear time', { timeout: 60_000 }, (unit) => {
  const text = `password login secret key passphrase echo cqlsh sqlplus @tcp ${unit.repeat(300_000 / unit.length)}`;
  const started = performance.now();
  redact(text, { toolOutput: true });
  expect(performance.now() - started).toBeLessThan(8_000);
});
