/**
 * Texts with a made-up secret that a masking rule finds only with more than its own line: the
 * value on the line after a command or a name, a table's rows under its header, a here-document, a
 * command over a line continuation, and a line whose rule a word far above it switches on
 * (DEV-37367). Each comes from a pattern of packages/sdk/src/redaction (tool-output.ts,
 * statements.ts), with names, values, blanks and line ends varied, in plain text, as messages of
 * the SDK's transcript and in JSON lines. A session cut near such a secret and masked part by part
 * keeps it; masked whole it does not.
 *
 * No secret-shaped literal is written here: every value is built at run time from a seed.
 */

export type Shape = {
  name: string;
  /** The whole text, each line with its line end. */
  lines: string[];
  /** The lines the cut is tried after: those of the shape and three around them, and a far word's. */
  near: [number, number];
  /** What must not stay, when the whole text is masked. */
  secret: string;
};

/** The same numbers for the same seed (mulberry32). */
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

const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGIT = '23456789';

/** A password nobody uses: letters of both cases and digits in turn, so no rule reads it as a word. */
function password(next: () => number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    const set = [UPPER, LOWER, DIGIT, LOWER][i % 4] ?? LOWER;
    out += set[Math.floor(next() * set.length)] ?? 'x';
  }
  return out;
}

const pick = <T>(next: () => number, from: readonly T[]): T =>
  from[Math.floor(next() * from.length)] as T;

/** What a rule reads over a line break: the lines, in order, around the value. */
type Template = { name: string; make: (value: string, next: () => number) => string[] };

const ENV_NAMES = ['DB_PASSWORD', 'API_TOKEN', 'ADMIN_PW', 'SECRET_KEY', 'SMTP_PASS'];
const PROMPTS = ['$ ', '# ', '% ', ''];
const HOSTS = ['web-1', 'db-2', 'cache-3', 'bastion'];
const USERS = ['deploy', 'root', 'admin', 'svc-ci'];

const ACROSS: Template[] = [
  {
    name: 'echo $VAR, the value on the next line',
    make: (v, r) => [`${pick(r, PROMPTS)}echo $${pick(r, ENV_NAMES)}`, v, 'ok'],
  },
  {
    name: 'printenv, the value on the next line',
    make: (v, r) => [`${pick(r, PROMPTS)}printenv ${pick(r, ENV_NAMES)}`, v, 'ok'],
  },
  {
    name: 'op read, the value on the next line',
    make: (v, r) => [`$ op read "op://Vault/${pick(r, HOSTS)}/password"`, v, 'ok'],
  },
  {
    name: 'a YAML block',
    make: (v, r) => [
      `${pick(r, ['api_token', 'password', 'db.secret', 'client_secret'])}: ${pick(r, ['>-', '|', '>', '|-'])}`,
      `${' '.repeat(2 + Math.floor(r() * 4))}${v}`,
      'next: 1',
    ],
  },
  {
    name: 'a question, the answer on the next line',
    make: (v, r) => [
      pick(r, [
        'What is the admin password?',
        'Root password?',
        'And the password for staging?',
        'pw?',
      ]),
      v,
      'Thanks.',
    ],
  },
  {
    name: 'a name, the value on the next line',
    make: (v, r) => [pick(r, ['Password:', 'password =', '**Password**:', 'Passwort:']), `  ${v}`],
  },
  {
    name: 'a Markdown table of logins',
    make: (v, r) => {
      const rows = 1 + Math.floor(r() * 5);
      const at = Math.floor(r() * rows);
      return [
        '| Host | User | Password |',
        '|---|---|---|',
        ...Array.from(
          { length: rows },
          (_, row) =>
            `| ${pick(r, HOSTS)} | ${pick(r, USERS)} | ${row === at ? v : password(r, 12)} |`,
        ),
        '',
      ];
    },
  },
  {
    name: 'a table with no outer pipes',
    make: (v, r) => [
      'Host | User | Pwd',
      '--- | --- | ---',
      `${pick(r, HOSTS)} | ${pick(r, USERS)} | ${password(r, 12)}`,
      `${pick(r, HOSTS)} | ${pick(r, USERS)} | ${v}`,
      '',
    ],
  },
  {
    name: 'a login pair under a Credentials column',
    make: (v, r) => [
      '| Service | Credentials |',
      '| --- | --- |',
      `| ${pick(r, HOSTS)} | ${pick(r, USERS)} / ${v} |`,
      '',
    ],
  },
  {
    name: 'a sudo -S here-document',
    make: (v, r) => [
      `sudo ${pick(r, ['-S', '--stdin', '-kS'])} apt-get update <<${pick(r, ['EOF', "'EOF'", '-END'])}`,
      v,
      'EOF',
    ],
  },
  {
    name: 'a --password-stdin here-document',
    make: (v, r) => [`docker login -u ${pick(r, USERS)} --password-stdin <<EOF`, v, 'EOF'],
  },
  {
    name: 'a passwd --stdin here-document',
    make: (v, r) => [`passwd --stdin ${pick(r, USERS)} <<EOF`, v, 'EOF'],
  },
  {
    name: 'an expect script',
    make: (v, r) => [`expect "${pick(r, ['Password:', 'passphrase:'])}"`, `send "${v}\\r"`],
  },
  {
    name: 'a vault table',
    make: (v, r) => [
      'Key         Value',
      '---         -----',
      `user        ${pick(r, USERS)}`,
      `password    ${v}`,
    ],
  },
  {
    name: 'an XML password over lines',
    make: (v) => ['<password>', `  ${v}`, '</password>'],
  },
  {
    name: 'a login and its value in JSON over lines',
    make: (v, r) => ['{', `  "username": "${pick(r, USERS)}",`, `  "value": "${v}"`, '}'],
  },
  {
    name: 'sshpass over a line continuation',
    make: (v, r) => ['sshpass \\', `  -p ${v} ssh ${pick(r, USERS)}@${pick(r, HOSTS)}`],
  },
  {
    name: 'docker login over a line continuation',
    make: (v, r) => [`docker login -u ${pick(r, USERS)} \\`, `  -p ${v} registry.internal`],
  },
  {
    name: 'curl -u over a line continuation',
    make: (v, r) => [
      'curl -sS \\',
      `  -u ${pick(r, USERS)}:${v} https://${pick(r, HOSTS)}.internal/`,
    ],
  },
  {
    name: 'gh secret set over a line continuation',
    make: (v) => ['gh \\', `secret set DEPLOY --body ${v}`],
  },
  {
    name: 'a password a line continuation parts',
    make: (v) => [`export DB_PASSWORD=${v.slice(0, 6)}\\`, `${v.slice(6)}`, 'ok'],
  },
  {
    name: 'a private key cut in its middle',
    make: (v, r) => [
      '-----BEGIN RSA PRIVATE KEY-----',
      ...Array.from({ length: 4 }, () => password(r, 64)),
      v.padEnd(48, 'Q'),
      '-----END RSA PRIVATE KEY-----',
    ],
  },
];

/** A line whose rule runs only when a word stands somewhere in the text, and such a word. */
const SWITCHED: { name: string; word: string; make: Template['make'] }[] = [
  {
    name: 'a -cli -a flag, switched on by a password word',
    word: 'The password rotation is due on Friday.',
    make: (v, r) => [`${pick(r, ['valkey-cli', 'keydb-cli'])} -h ${pick(r, HOSTS)} -a ${v} ping`],
  },
  {
    name: 'a login pair, switched on by a password word',
    word: 'Use the credentials from the vault.',
    make: (v, r) => [`I logged in with ${pick(r, USERS)} / ${v}`],
  },
  {
    name: 'a login with a value, switched on by a login word',
    word: 'Sign in before you run it.',
    make: (v, r) => [`ssh as ${pick(r, USERS)} with ${v}`],
  },
  {
    name: 'a key in another language, switched on by a key word',
    word: 'The token is in the usual place.',
    make: (v) => [`cheie: ${v}`],
  },
  {
    name: 'ECHO in capitals, switched on by echo',
    word: '$ echo done',
    make: (v, r) => [`ECHO $${pick(r, ENV_NAMES)}`, v, 'ok'],
  },
  {
    name: 'a login and its Value, switched on by "value"',
    word: '{"name": "region", "value": "eu-west"}',
    make: (v, r) => [`"Username": "${pick(r, USERS)}", "Value": "${v}"`],
  },
];

const filler = (from: number, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `Line ${from + i}: we looked at how the tunnel reaches the API.`,
  );

/** How a shape's lines stand in a session. */
const FORMS = [
  'plain',
  'crlf',
  'indented',
  'transcript',
  'json lines',
  'one record a line',
] as const;
type Form = (typeof FORMS)[number];

const record = (role: string, content: string) =>
  JSON.stringify({ type: role, message: { role, content }, uuid: 'u-1' });

/** The lines of a session that holds `shape` after `before`, in one form; each with its line end. */
function inForm(form: Form, before: string[], shape: string[], after: string[]): string[][] {
  const end = form === 'crlf' ? '\r\n' : '\n';
  if (form === 'indented') {
    return [before, shape.map((line) => `    ${line}`), after].map((lines) =>
      lines.map((line) => `${line}\n`),
    );
  }
  if (form === 'transcript') {
    // The shape is one message of several lines, as toTranscript writes one.
    const message = [`user: ${shape[0] ?? ''}`, ...shape.slice(1)];
    return [
      before.map((line) => `assistant: ${line}`),
      message,
      after.map((l) => `tool: ${l}`),
    ].map((lines) => lines.map((line) => `${line}\n`));
  }
  if (form === 'json lines') {
    // The shape is one record: its line breaks are escapes, and no cut falls into it.
    return [
      before.map((line) => record('assistant', line)),
      [record('user', shape.join('\n'))],
      after.map((line) => record('assistant', line)),
    ].map((lines) => lines.map((line) => `${line}\n`));
  }
  if (form === 'one record a line') {
    // A tool call in one record and what it printed in the next: each line a record of its own.
    return [
      before.map((line) => record('assistant', line)),
      shape.map((line, i) => record(i % 2 === 0 ? 'assistant' : 'user', line)),
      after.map((line) => record('assistant', line)),
    ].map((lines) => lines.map((line) => `${line}\n`));
  }
  return [before, shape, after].map((lines) => lines.map((line) => `${line}${end}`));
}

/**
 * `count` shapes, the same for the same seed: every template in turn, in every form in turn, each
 * time with other names, blanks and values.
 */
export function shapes(count: number, seed = 37367): Shape[] {
  const next = random(seed);
  const out: Shape[] = [];
  for (let i = 0; out.length < count; i++) {
    const form = FORMS[Math.floor(i / (ACROSS.length + SWITCHED.length)) % FORMS.length] ?? 'plain';
    const at = i % (ACROSS.length + SWITCHED.length);
    const secret = password(next, 10 + Math.floor(next() * 14));
    const across = ACROSS[at];
    const switched = SWITCHED[at - ACROSS.length];
    const made = (across ?? switched)?.make(secret, next) ?? [];
    // A switch word stands above the shape, with lines between that take a cut.
    const far = switched ? [switched.word, ...filler(100, 2 + Math.floor(next() * 4))] : [];
    const before = [...filler(0, 3 + Math.floor(next() * 3)), ...far];
    const [head = [], body = [], tail = []] = inForm(form, before, made, filler(200, 4));
    const from = switched ? head.length - far.length : head.length - 3;
    out.push({
      name: `${(across ?? switched)?.name} (${form}, ${i})`,
      lines: [...head, ...body, ...tail],
      near: [
        Math.max(0, from),
        Math.min(head.length + body.length + 3, head.length + body.length + tail.length - 1),
      ],
      secret,
    });
  }
  return out;
}

/** The 12 texts of the second check of pull request #1112: [name, before the cut, after it, the secret]. */
export function reviewCases(): [string, string, string, string][] {
  const a = ['Zx9q', 'Lm27', 'vTrb'].join('');
  const b = ['Qm4w', 'Nb81', 'kLop'].join('');
  const keyLine = (start: string) =>
    `${start}${'x7ZkLQp9v2nYt8Jr5sWq1LmNcVbGhTyUiOpAsDfGhJkLzXc'.slice(0, 64 - start.length).padEnd(64 - start.length, 'A')}\n`;
  const lastKeyLine = keyLine(['Qw8E', 'rTyU'].join(''));
  return [
    ['echo $VAR, value on the next line', '$ echo $DB_PASSWORD\n', `${a}\nok\n`, a],
    ['printenv, value on the next line', '$ printenv API_TOKEN\n', `${a}44\nok\n`, `${a}44`],
    ['op read, value on the next line', '$ op read "op://Vault/db/password"\n', `${a}\nok\n`, a],
    ['YAML block', 'api_token: >-\n', `  ${a}44aa\nnext: 1\n`, `${a}44aa`],
    ['question, answer on the next line', 'What is the admin password?\n', `${a}\nThanks.\n`, a],
    [
      'Markdown table, cut after its separator',
      '| Host | User | Password |\n|---|---|---|\n',
      `| web-1 | deploy | ${a} |\n| web-2 | deploy | ${b} |\n\n`,
      a,
    ],
    [
      'Markdown table, cut between two rows',
      `| Host | User | Password |\n|---|---|---|\n| web-1 | deploy | Aa3x${a.slice(4)} |\n`,
      `| web-2 | deploy | ${b} |\n\n`,
      b,
    ],
    [
      'private key, cut in its middle',
      `-----BEGIN RSA PRIVATE KEY-----\n${keyLine('MIIEowIBAAKCAQEA').repeat(3)}`,
      `${lastKeyLine.repeat(3)}-----END RSA PRIVATE KEY-----\n`,
      lastKeyLine.trimEnd(),
    ],
    ['sudo -S heredoc', 'sudo -S apt update <<EOF\n', `${a}\nEOF\n`, a],
    [
      'docker login --password-stdin',
      'docker login -u ci --password-stdin <<EOF\n',
      `${a}\nEOF\n`,
      a,
    ],
    [
      'a token a line break parts',
      `token: ${['ghp_aB3dE5gH', '7jK9mN1pQ3sT5v'].join('')}\\\n`,
      'W7yZ9bD1fG3hJ5k\n',
      'W7yZ9bD1fG3hJ5k',
    ],
    // Control: a secret that sits whole on one line is masked either way.
    ['control: a secret on one line', 'notes\n', `export DB_PASSWORD="${a}"\n`, a],
  ];
}
