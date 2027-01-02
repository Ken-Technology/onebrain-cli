import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// DEV-14127, second round. A source is masked with the tool-output rules (redaction-tool-output
// .test.ts); these password shapes still went through them: a short name (`pw`, `pwd`, `pass`), a
// Markdown table row, a dash, a few words between the name and its value, `new password`, `use ...
// as the password`, a login pair, the value on the next line, a name in another language, and the
// password flags of docker login, redis-cli, htpasswd, openssl, samba and chpasswd. And in a Codex
// record, whose tool output is JSON in a JSON string, a quoted password stood behind an escape the
// rules did not read. Every value is built at run time from a seeded generator, so no whole secret
// sits in this file and every run reads the same text.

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
const next = random(141272);
const from = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
/** A password a person picks: a word, digits and a symbol. */
const typed = () =>
  `${from('BCDFGHJKLMNPRSTVW', 1)}${from('aeiou', 1)}nter${from('0123456789', 3)}!`;

/** The text masked as a source is. A session is masked on its machine first: twice is as once. */
const tool = (text: string) => {
  const once = redact(text, { toolOutput: true });
  if (text.length < 100_000) expect(redact(once.text, { toolOutput: true }).text).toBe(once.text);
  return once;
};

// The linear-time tests guard against a regex that reads a long run again from each of its
// places, which is quadratic in the run. Written that way on purpose, such a regex took 32 to 79
// seconds on one of the texts below: PASSWORD_FOR's old lookbehind over a run of spaces
// (DEV-17895), PGPASS_PORT's old unbounded runs (DEV-17752), and a word run with no bound after
// `password for`. The linear code reads each text in 0.3 seconds or less on a loaded
// machine, but the 27 texts of the fourth round took 5.4 to 6.1 seconds together on loaded machines, so
// a 5-second bound on their sum failed with no slow code at all (DEV-20581). Each text now has an
// 8-second bound of its own: room for a runner 25 times slower (pinned to one core shared with
// three busy loops, the slowest text took 5.7 seconds), and still 4 times under the fastest of
// those quadratic regexes. Up to three reads: one under the bound is enough, so a stall that lands
// on one read does not count. A read past twice the bound is slow code, not a stall, so it fails
// at once instead of costing two more reads of half a minute or more.
const LINEAR_BOUND_MS = 8_000;

/** Each text is read by the tool-output rules in under LINEAR_BOUND_MS, at its best of three reads. */
function expectEachReadInLinearTime(texts: string[]) {
  for (const text of texts) {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      tool(text);
      const ms = performance.now() - started;
      best = Math.min(best, ms);
      if (best < LINEAR_BOUND_MS || ms >= 2 * LINEAR_BOUND_MS) break;
    }
    expect(best, `${JSON.stringify(text.slice(0, 30))}: ${best.toFixed(0)} ms`).toBeLessThan(
      LINEAR_BOUND_MS,
    );
  }
}

/** The text in each place a session carries it: as is, and in the three records below. */
const contexts: [string, (text: string) => string, (masked: string) => void][] = [
  ['as text', (text) => text, () => {}],
  [
    'in a Claude Code tool result',
    (text) =>
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: `line1\n${text}\nline3` }] },
      }),
    (masked) => JSON.parse(masked),
  ],
  [
    'in a Claude Code tool call',
    (text) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: text } }] },
      }),
    (masked) => JSON.parse(masked),
  ],
  [
    "in a Codex tool's output",
    (text) =>
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          output: JSON.stringify({ output: text, metadata: { exit_code: 0 } }),
        },
      }),
    (masked) => {
      const record = JSON.parse(masked) as { payload: { output: string } };
      JSON.parse(record.payload.output);
    },
  ],
];

const shapes: [string, (value: string) => string][] = [
  ['a table row', (x) => `| Password | ${x} |`],
  ['a table row with a name before', (x) => `| root password | ${x} |`],
  ['a table row in bold and backticks', (x) => `| **Password** | \`${x}\` |`],
  ['a table row with a short name', (x) => `| pw | ${x} |`],
  ['a quoted table cell', (x) => `| Password | "${x}" |`],
  ['a table row in a diff', (x) => `+| Password | ${x} |`],
  ['a table row from cat -n', (x) => `     1\t| Password | ${x} |`],
  ['a table row from grep -n', (x) => `notes.md:12:| Password | ${x} |`],
  ['a table row from the Read tool', (x) => `    12→| pw | ${x} |`],
  ['a dash', (x) => `Password - ${x}`],
  ['an en dash', (x) => `Password – ${x}`],
  ['pw:', (x) => `user: admin, pw: ${x}`],
  ['pwd=', (x) => `pwd=${x}`],
  ['pass:', (x) => `user admin pass: ${x}`],
  ['words between the name and the verb', (x) => `the root password on host-a is ${x}`],
  ['a longer phrase between', (x) => `the password for user root on host host-a is ${x}`],
  ['is:', (x) => `The password is: ${x}`],
  ['set to', (x) => `the password was set to ${x}`],
  ['new password', (x) => `new password ${x}`],
  ['temporary password', (x) => `temporary password ${x}`],
  ['use ... as the password', (x) => `use ${x} as the password`],
  ['use ... as the root password', (x) => `use ${x} as the root password.`],
  ['a login with a slash', (x) => `log in with admin / ${x}`],
  ['a login pair with a colon', (x) => `creds are admin:${x}`],
  ['credentials:', (x) => `credentials: admin:${x}`],
  ['the value on the next line', (x) => `Password:\n${x}`],
  ['the value on the next line, indented', (x) => `Password:\n    ${x}`],
  ['bold', (x) => `Password: **${x}**`],
  ['a bold name', (x) => `**Password:** ${x}`],
  ['German', (x) => `Passwort: ${x}`],
  ['Spanish', (x) => `contraseña: ${x}`],
  ['French', (x) => `mot de passe: ${x}`],
  ['Romanian', (x) => `parola: ${x}`],
  ['Russian', (x) => `пароль: ${x}`],
  ['docker login -p', (x) => `docker login -u ci -p ${x} registry.example.test`],
  ['helm registry login -p', (x) => `helm registry login r.example.test -u ci -p ${x}`],
  ['redis-cli -a', (x) => `redis-cli -h cache.example.test -p 6379 -a ${x} ping`],
  ['--pw', (x) => `tool --pw ${x}`],
  ['--pwd', (x) => `tool --pwd ${x}`],
  ["plink's -pw", (x) => `plink -pw ${x} root@host.example.test`],
  ['htpasswd -b', (x) => `htpasswd -b -c .htpasswd admin ${x}`],
  ['htpasswd -nb', (x) => `htpasswd -nbB admin ${x}`],
  ['htpasswd with a bcrypt cost', (x) => `htpasswd -B -C 10 -b file admin ${x}`],
  ["openssl's -passin pass:", (x) => `openssl rsa -in k.pem -passin pass:${x}`],
  ["openssl's -pass pass:", (x) => `openssl enc -aes256 -pass pass:${x}`],
  ['smbclient -U user%', (x) => `smbclient //host/share -U admin%${x}`],
  ['smbclient --user=', (x) => `smbclient //host/share --user=admin%${x}`],
  ['echo | chpasswd', (x) => `echo 'root:${x}' | chpasswd`],
  ['echo | sudo chpasswd', (x) => `echo "root:${x}" | sudo chpasswd`],
  ['chpasswd <<<', (x) => `chpasswd <<< 'root:${x}'`],
  ['sshpass -P before -p', (x) => `sshpass -P 'Password:' -p ${x} ssh root@host`],
];

describe('the tool-output rules mask the password shapes that went through them', () => {
  for (const [place, wrap, parse] of contexts) {
    it.each(shapes)(`%s, ${place}`, (_name, shape) => {
      const value = typed();
      const text = wrap(shape(value));
      const out = tool(text);
      expect(out.text).not.toContain(value);
      expect(out.found.secret).toBeGreaterThan(0);
      parse(out.text);
      expect(tool(out.text).found).toEqual({});
    });
  }
});

describe('in a Codex record, a quoted password in the JSON of its JSON string', () => {
  const codex = (text: string) =>
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call_output', output: JSON.stringify({ output: text }) },
    });
  const call = (text: string) =>
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        arguments: JSON.stringify({ command: ['bash', '-lc', text] }),
      },
    });
  it.each([
    ['sshpass -p "..."', (x: string) => `sshpass -p "${x}" ssh root@host`],
    ['mysql -p"..."', (x: string) => `mysql -uroot -p"${x}" -e "select 1"`],
    ['password = "..."', (x: string) => `password = "${x}"`],
    ['password is "..."', (x: string) => `the password is "${x}"`],
    ['password: "..." in YAML', (x: string) => `db:\n  password: "${x}"`],
    ['"password": "..." in JSON', (x: string) => `{"user": "app", "password": "${x}"}`],
    ['curl -d with JSON', (x: string) => `curl -d '{"password":"${x}"}' https://x.example.test`],
  ])('%s', (_name, shape) => {
    for (const record of [codex, call]) {
      const value = typed();
      const text = record(shape(value));
      expect(redact(text).text).toContain(value);
      const out = tool(text);
      expect(out.text).not.toContain(value);
      const parsed = JSON.parse(out.text) as { payload: { output?: string; arguments?: string } };
      JSON.parse(parsed.payload.output ?? parsed.payload.arguments ?? '');
      expect(tool(out.text).found).toEqual({});
    }
  });

  it('masks a long hex run split across the lines of the output', () => {
    const hex = from('0123456789abcdef', 64);
    const text = codex(`out:\n${hex.slice(0, 32)}\n${hex.slice(32)}`);
    const out = tool(text).text;
    expect(out).not.toContain(hex.slice(0, 32));
    expect(out).not.toContain(hex.slice(32));
  });
});

// A `/` made the value a path to the rules after a short name, in a login pair and after `--pw`,
// so a password in base64 (`openssl rand -base64 12` writes one in five with a `/`) stayed.
describe('a password with a slash in it', () => {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  /** A password in base64 with a `/` and a `+` in it, as openssl writes one. */
  const base64 = () => `${from(B64, 3)}9/${from(B64, 4)}+${from(B64, 5)}`;
  /** A password a person writes with a `/`. */
  const dated = () => `${from('BCDFGHJKLMNPRSTVW', 1)}ummer/20${from('0123456789', 2)}`;
  it.each([
    ['pw:', (x: string) => `user: admin, pw: ${x}`],
    ['pass:', (x: string) => `user admin pass: ${x}`],
    ['a table row with a short name', (x: string) => `| pw | ${x} |`],
    ['a login with a slash', (x: string) => `log in with admin / ${x}`],
    ['a login pair with a colon', (x: string) => `creds are admin:${x}`],
    ['--pw', (x: string) => `tool --pw ${x}`],
    ["plink's -pw", (x: string) => `plink -pw ${x} root@host.example.test`],
  ])('%s', (_name, shape) => {
    for (const value of [base64(), dated()]) {
      for (const [place, wrap, parse] of contexts) {
        const out = tool(wrap(shape(value)));
        expect(out.text, place).not.toContain(value);
        parse(out.text);
      }
    }
  });
});

describe("samba's DOMAIN\\user%password", () => {
  it.each([
    ['bare', (x: string) => `smbclient //host/share -U CORP\\admin%${x}`],
    ['quoted', (x: string) => `smbclient //host/share -U 'CORP\\admin%${x}'`],
  ])('%s', (_name, shape) => {
    for (const [place, wrap, parse] of contexts) {
      const value = typed();
      const out = tool(wrap(shape(value)));
      expect(out.text, place).not.toContain(value);
      parse(out.text);
    }
  });
});

describe('the new password rules keep what is not a password', () => {
  it.each([
    ['test counts', 'pass: 48\n| pass | 12 |\n| Pass | ✓ |'],
    ['a verb', 'The tests pass: `pnpm vitest run packages/domain`'],
    ['a ticket id', 'Follow-ups from the first pass: DEV-14127, DEV-17491'],
    ['a sentence after pass:', 'g1 pass: "Asked 3 times, answered 2 times."'],
    ['a working directory', 'pwd: /work/projects/acme-app-2\nPWD=/srv/app-2\npwd=$(pwd)'],
    ['a file name', 'pass: app.e2e.ts'],
    ['a go test line', '--- PASS: TestParse (0.00s)\n--- PASS: TestParse2 (0.00s)'],
    ['an automake test line', 'PASS: test_foo\nPASS: foo-test\nPASS: tests/foo.test.ts'],
    ['a relative path', 'pass: tests/foo.test.ts; pwd: projects/acme-app-2; pw: ~/src/x1'],
    ['a column description', "| password | string | The user's password |"],
    ['a test result table', '| test_login | pass | 3f2a1b |\n| test_logout | pass | 0.12s |'],
    ['a regex', 's/(=[^=]*(KEY|SECRET|PASSWORD|TOKEN)[^=]*=).*/\\1x/; (?:pw|pwd|pass|has[łl]o)'],
    ['words after a dash', 'Password - required\nPassword - 8 characters'],
    ['a hasher', 'use argon2id as the password hash; use bcrypt as the password hasher'],
    ['1Password', 'use 1Password as the password manager; creds are in 1Password'],
    ['a sign-in choice', 'log in with GitHub / Google; sign in with SSO/SAML; login as root/admin'],
    ['a time', 'Login: 10:30:00\nLast login: Wed Nov 27 10:00:00 2026 from 192.0.2.4'],
    ['a host and port', 'credentials: shop_ro@db.example.test:5433'],
    ['an op reference', 'credentials: op://Vault/item/field'],
    ['a key and a string in code', 'print("\\npost-login bindings:" + str(bindings))'],
    ['flags that are no password', 'docker run -p 8080:80 img; redis-cli -h h -p 6379 ping; ls -a'],
    ['docker login from stdin', 'docker login ghcr.io -u me --password-stdin'],
    ['htpasswd that prompts', 'htpasswd -c /etc/nginx/.htpasswd admin'],
    [
      'openssl reading a password',
      'openssl rsa -passin env:KEYPASS; openssl rsa -passin file:/run/pw',
    ],
    ['a pipe to another command', "echo 'a:b' | sort"],
    ['references', 'redis-cli -a $REDIS_PASSWORD ping; pw: ****; PW=$PW'],
    ['a schema on the next line', 'password:\n  type: string\n  minLength: 12'],
    ['a list on the next line', 'Password:\n\n1. Open the settings'],
    ['a reset link', 'the password reset link is https://app.example.test/reset/abc123'],
    ['a new policy', 'new password policy; default password hashes'],
  ])('%s', (_name, text) => {
    expect(tool(text)).toEqual(redact(text));
  });
});

// DEV-17752, third round. These shapes still went through: a shell line continuation (a backslash
// at the end of a line) between a command and its password flag, global options before `docker
// login`, a Markdown table with a password column, a sudo prompt kept as a note, a short name with a
// verb, a password named with no verb, a name in another language with that language's verb, curl's
// `-u user:...`, `sudo -S` fed by echo or a here-string, the password flags of the ldap tools,
// sqlcmd, mongosh, `az login`, ssh-keygen and `net user`, a `.pgpass` line, a redis `AUTH` line, and
// a short `Authorization: Basic` value.
describe('the third round of password shapes', () => {
  const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  /** A random password with a symbol in it. */
  const symbol = () => `${from(ALNUM, 5)}#${from(ALNUM, 6)}`;
  const codexCall = (text: string) =>
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        arguments: JSON.stringify({ command: ['bash', '-lc', text], workdir: '/w' }),
      },
    });
  const places: [string, (text: string) => string][] = [
    ...contexts.map(([place, wrap]): [string, (text: string) => string] => [place, wrap]),
    ["in a Codex tool's call", codexCall],
  ];
  const round3: [string, (value: string) => string][] = [
    ['sshpass \\ -p', (x) => `sshpass \\\n  -p ${x} ssh root@host`],
    ['sshpass \\ -p, not indented', (x) => `sshpass \\\n-p ${x} ssh root@host`],
    ['mysql \\ -p', (x) => `mysql -u root \\\n  -p${x} shop`],
    ['docker login \\ -p', (x) => `docker login -u ci \\\n  -p ${x} \\\n  r.example.test`],
    ['redis-cli \\ -a', (x) => `redis-cli -h host \\\n  -a ${x} ping`],
    ['smbclient \\ -U', (x) => `smbclient //host/share \\\n  -U admin%${x}`],
    ['htpasswd -b \\', (x) => `htpasswd -b \\\n  .htpasswd admin ${x}`],
    ['curl \\ -u', (x) => `curl -s \\\n  -u admin:${x} \\\n  https://h.example.test`],
    ['a continuation with a CRLF', (x) => `sshpass \\\r\n  -p ${x} ssh root@host`],
    ['docker -H before login', (x) => `docker -H tcp://h:2375 login -u ci -p ${x} r.example.test`],
    ['docker --context before login', (x) => `docker --context prod login -u ci -p ${x} r`],
    ['az login -p', (x) => `az login -u ci@x.example.test -p ${x}`],
    ['az acr login -p', (x) => `az acr login -n reg -u ci -p ${x}`],
    [
      'a password column',
      (x) => `| Host | User | Password |\n|---|---|---|\n| host-a | root | ${x} |`,
    ],
    [
      'a bold password column, in backticks',
      (x) => `| Service | Login | **Password** |\n| --- | --- | --- |\n| db | admin | \`${x}\` |`,
    ],
    [
      'a password column from cat -n',
      (x) => `     1\t| Host | DB Password |\n     2\t|:---|:---:|\n     3\t| db | ${x} |`,
    ],
    ['a pw column in a diff', (x) => `+| user | pw |\n+|---|---|\n+| admin | ${x} |`],
    ['a password column, second row', (x) => `| u | passwd |\n|-|-|\n| a | n/a |\n| b | ${x} |`],
    ['Password for root:', (x) => `Password for root: ${x}`],
    ['a sudo prompt', (x) => `[sudo] password for admin@db.example.test: ${x}`],
    ['the pw is', (x) => `the pw is ${x}`],
    ['root pass is', (x) => `root pass is ${x}`],
    ['pass was', (x) => `the pass was ${x}`],
    ['with password', (x) => `log in as admin with password ${x}`],
    ['try password', (x) => `try password ${x} on the console`],
    ['admin password', (x) => `admin password ${x}`],
    ['parola este', (x) => `parola este ${x}`],
    ['Passwort ist', (x) => `das Passwort ist ${x}`],
    ['contraseña es', (x) => `la contraseña es ${x}`],
    ['mot de passe est', (x) => `le mot de passe est ${x}`],
    ['curl -u, bare', (x) => `curl -u admin:${x} https://h.example.test/`],
    ['curl --user, bare', (x) => `curl --user admin:${x} https://h.example.test/`],
    ['curl -u, glued', (x) => `curl -uadmin:${x} https://h.example.test/`],
    ['echo | sudo -S', (x) => `echo '${x}' | sudo -S apt-get update`],
    ['echo | sudo -k -S', (x) => `echo ${x} | sudo -k -u root -S true`],
    ['sudo -S <<<', (x) => `sudo -S <<< '${x}' systemctl restart x`],
    ['sudo -S cmd <<<', (x) => `sudo -S systemctl restart x <<< ${x}`],
    ['ldapsearch -w', (x) => `ldapsearch -x -D cn=admin,dc=x -w ${x} -b dc=x`],
    ['ldapsearch -w after a quoted DN', (x) => `ldapsearch -x -D "cn=admin,dc=x" -w ${x}`],
    ['sqlcmd -P', (x) => `sqlcmd -S db -U sa -P ${x} -Q "select 1"`],
    ['mongosh -p', (x) => `mongosh -u admin -p ${x} --authenticationDatabase admin`],
    ['ssh-keygen -N', (x) => `ssh-keygen -t ed25519 -N '${x}' -f k`],
    ['net user', (x) => `net user admin ${x} /add`],
    ['a .pgpass line', (x) => `db.example.test:5432:shop:shop_app:${x}`],
    ['a redis AUTH line', (x) => `redis-cli -h h\n> AUTH ${x}`],
    ['a redis AUTH with a user', (x) => `127.0.0.1:6379> AUTH default ${x}`],
  ];
  for (const [place, wrap] of places) {
    it.each(round3)(`%s, ${place}`, (_name, shape) => {
      for (const value of [typed(), symbol()]) {
        const text = wrap(shape(value));
        const out = tool(text);
        expect(out.text).not.toContain(value);
        if (place !== 'as text') JSON.parse(out.text);
        expect(tool(out.text).found).toEqual({});
      }
    });
  }

  it('masks a short Authorization: Basic value', () => {
    for (const value of [typed(), symbol()]) {
      const basic = Buffer.from(`admin:${value}`).toString('base64');
      for (const [place, wrap] of places) {
        for (const header of [
          `Authorization: Basic ${basic}`,
          `"Authorization": "Basic ${basic}"`,
        ]) {
          expect(tool(wrap(`GET / HTTP/1.1\n${header}\n`)).text, place).not.toContain(basic);
        }
      }
    }
  });

  it.each([
    ['a test result table', '| Test | Pass | Time |\n|---|---|---|\n| test_login | ✓ | 0.12s |'],
    ['a password column of notes', '| User | Password |\n|---|---|\n| admin | see 1Password |'],
    [
      'a password column with no value',
      '| User | Password |\n|---|---|\n| admin | n/a |\n| b | — |',
    ],
    ['a column table that names no password', '| Host | User |\n|---|---|\n| host-a | r00t-2 |'],
    ['a continued command', 'git fetch \\\n  origin main\ndocker run \\\n  -p 8080:80 nginx'],
    ['a port after a mongo container', 'docker run --name mongo -p 27017:27017 mongo:7'],
    ['words after a password name', 'use the admin password manager; default password hashes'],
    ['a count after a password name', 'password 2 of 3; try password reset'],
    [
      'a flag after a password flag',
      'psql --password --host db; pg_dump --password --port=5432 shop',
    ],
    ['a test pass', 'the test pass is flaky; first pass is DEV-14127'],
    ['a ticket id after pass', 'first pass: DEV-14127\n| pass | DEV-14127 |\nPASS: DEV-14127'],
    ['a SQL column type', 'create table u (password VARCHAR(255) NOT NULL, b CHAR(60))'],
    ['a compiler line', 'src/a.go:12:5:error:undefined'],
    ['a prompt with words after it', 'Password for each user: must be 12 characters'],
    ['sudo -S from a variable', 'echo "$PW" | sudo -S true; sudo -S true <<< "$PW"'],
    ['ssh-keygen with no passphrase', "ssh-keygen -t ed25519 -N '' -f k"],
    ['net user that sets none', 'net user bob /delete; net user admin * /add'],
    ['AUTH in words', 'AUTH required\nauth: oauth'],
    ['curl -u with no password', 'curl -u admin https://h.example.test; curl -u "$U:$P" x'],
    [
      'a Basic scheme with no value',
      'WWW-Authenticate: Basic realm="x"\nAuthorization: Basic $B64',
    ],
  ])('keeps %s', (_name, text) => {
    expect(tool(text)).toEqual(redact(text));
  });

  it('masks a ticket-shaped password after any name but pass', () => {
    const value = `${from('ABCDEFGHJKLMNPQRSTUVWXYZ', 7)}-${from('0123456789', 4)}`;
    for (const shape of [
      `DB_PASS=${value}`,
      `pw: ${value}`,
      `| Password | ${value} |`,
      `| pw | ${value} |`,
      `new password ${value}`,
      `log in with admin / ${value}`,
      `pwd is ${value}`,
      `admin password ${value}`,
      `| Host | Password |\n|---|---|\n| a | ${value} |`,
    ]) {
      for (const [place, wrap] of places) {
        expect(tool(wrap(shape)).text, `${shape}, ${place}`).not.toContain(value);
      }
    }
  });

  it('reads a long word run after a .pgpass port in linear time', () => {
    expectEachReadInLinearTime([
      `:1:${'a'.repeat(200_000)}`,
      `x:12:${'b'.repeat(5_000)}`.repeat(40),
    ]);
  });

  it('keeps a git hash that starts a line of tool output in a JSON record', () => {
    const sha = from('0123456789abcdef', 40);
    for (const [place, wrap] of places) {
      expect(tool(wrap(`git log --format=%H\n${sha}\n${sha}`)).text, place).toContain(sha);
    }
  });
});

// DEV-17895, fourth round. A retest found these one step aside from the
// third round's rules: a password fed on stdin (`sudo --stdin`, a sudo here-document,
// `--password-stdin`, `passwd --stdin`, a doubled echo into passwd), a `Pwd` or `Password (...)`
// column and a table with no outer pipes, a prompt with a quoted user, ssh's passphrase prompt,
// `pw` and `pwd` before `for`, `admin pw ...`, plural names, German `lautet` and words between a
// foreign name and its verb, more command-line password flags, and three shapes of code.
describe('the fourth round of password shapes', () => {
  const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  /** A random password with a symbol in it. */
  const symbol = () => `${from(ALNUM, 5)}#${from(ALNUM, 6)}`;
  const places: [string, (text: string) => string][] = [
    ...contexts.map(([place, wrap]): [string, (text: string) => string] => [place, wrap]),
    [
      'in a Claude Code text block',
      (text) =>
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: `Done. Summary:\n\n${text}\n` }] },
        }),
    ],
    [
      "in a Codex tool's call",
      (text) =>
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            arguments: JSON.stringify({ command: ['bash', '-lc', text], workdir: '/w' }),
          },
        }),
    ],
  ];
  const round4: [string, (value: string) => string][] = [
    // A password fed on stdin.
    ['echo | sudo --stdin', (x) => `echo '${x}' | sudo --stdin apt-get update`],
    ['sudo --stdin <<<', (x) => `sudo --stdin systemctl restart x <<< '${x}'`],
    ['a sudo here-document', (x) => `sudo -S systemctl restart x <<EOF\n${x}\nEOF`],
    ['a quoted sudo here-document', (x) => `sudo --stdin true <<'EOF'\n${x}\nEOF`],
    ['echo | --password-stdin', (x) => `echo '${x}' | docker login -u ci --password-stdin r`],
    ['--password-stdin <<<', (x) => `docker login -u ci --password-stdin r <<< '${x}'`],
    ['--password-stdin <<EOF', (x) => `docker login -u ci --password-stdin r <<EOF\n${x}\nEOF`],
    ['echo | passwd --stdin', (x) => `echo '${x}' | passwd --stdin root`],
    ['passwd --stdin <<<', (x) => `passwd --stdin root <<< "${x}"`],
    ['a doubled echo into passwd', (x) => `echo -e "${x}\\n${x}" | passwd root`],
    ['a doubled echo into sudo passwd', (x) => `echo -e '${x}\\n${x}\\n' | sudo passwd admin`],
    // Tables.
    ['a Pwd column', (x) => `| Host | User | Pwd |\n|---|---|---|\n| host-a | root | ${x} |`],
    ['a Password (root) column', (x) => `| Host | Password (root) |\n|---|---|\n| host-a | ${x} |`],
    [
      'a bold Password (...) column',
      (x) => `| Host | **Password** (db) |\n|---|---|\n| h | ${x} |`,
    ],
    ['no outer pipes', (x) => `Host | User | Password\n--- | --- | ---\nhost-a | root | ${x}`],
    ['no outer pipes, second row', (x) => `User | Pwd\n:-- | --:\nb | n/a\nadmin | \`${x}\``],
    ['no outer pipes, leading only', (x) => `| Host | Password\n| --- | ---\n| host-a | ${x}`],
    [
      'no outer pipes, from the Read tool',
      (x) => `     1→Host | Password\n     2→--- | ---\n     3→host-a | ${x}`,
    ],
    [
      'no outer pipes, from cat -n',
      (x) => `     1\tHost | Password\n     2\t--- | ---\n     3\thost-a | ${x}`,
    ],
    ['no outer pipes, in a diff', (x) => `+Host | Password\n+--- | ---\n+host-a | ${x}`],
    // Prompts kept as notes.
    ["Password for 'admin':", (x) => `Password for 'admin': ${x}`],
    ['Password for "admin@db":', (x) => `Password for "admin@db.example.test": ${x}`],
    ["ssh's passphrase prompt", (x) => `Enter passphrase for key '/root/.ssh/id_ed25519': ${x}`],
    ['pw for root:', (x) => `pw for root: ${x}`],
    ['pwd for admin@db:', (x) => `pwd for admin@db: ${x}`],
    ['the pwd for the db is', (x) => `the pwd for the db is ${x}`],
    ['the pw for root on host-a was', (x) => `the pw for root on host-a was ${x}`],
    // Short or plural names.
    ['admin pw', (x) => `admin pw ${x}`],
    ['passwords:', (x) => `passwords: ${x}`],
    ['the passwords are X and Y', (x) => `the passwords are ${x} and ${x}`],
    ['passwords: X, Y', (x) => `Passwords: ${x}, ${x}`],
    // Other languages.
    ['Passwort lautet', (x) => `Das Passwort lautet ${x}`],
    ['Passwort lautet:', (x) => `Das Passwort lautet: ${x}`],
    ['Passwort für root ist', (x) => `das Passwort für root ist ${x}`],
    ['parola pentru root este', (x) => `parola pentru root este ${x}`],
    ['parola de root e', (x) => `parola de root e ${x}`],
    ['contraseña del admin es', (x) => `la contraseña del admin es ${x}`],
    ['mot de passe de root est', (x) => `le mot de passe de root est ${x}`],
    // Command-line password flags.
    ['ipmitool -P', (x) => `ipmitool -I lanplus -H 192.0.2.1 -U admin -P ${x} chassis status`],
    ['xfreerdp /p:', (x) => `xfreerdp /v:h.example.test /u:admin /p:${x}`],
    ['xfreerdp /p:"..."', (x) => `xfreerdp /u:admin /p:"${x}" /v:h.example.test`],
    ['net use /user:', (x) => `net use \\\\h\\share /user:admin ${x}`],
    ['net use Z: /user:', (x) => `net use Z: \\\\h\\share /user:CORP\\admin ${x} /persistent:no`],
    ['net use, password before /user:', (x) => `net use Z: \\\\h\\share ${x} /user:admin`],
    [
      'net use, quoted password before /user:',
      (x) => `net use \\\\h\\share '${x}' /user:CORP\\admin /persistent:no`,
    ],
    ['zip -P', (x) => `zip -P ${x} out.zip a.txt`],
    ['zip -r -P', (x) => `zip -r -P '${x}' out.zip dir`],
    ['unzip -P', (x) => `unzip -P ${x} out.zip`],
    ['7z -p', (x) => `7z a -p${x} out.7z a.txt`],
    ['7za -p quoted', (x) => `7za x -p'${x}' out.7z -o/tmp/x`],
    ['http -a', (x) => `http -a admin:${x} GET https://h.example.test/`],
    ['https --auth', (x) => `https --auth 'admin:${x}' h.example.test/api`],
    ['openssl enc -k', (x) => `openssl enc -aes-256-cbc -salt -k ${x} -in a -out a.enc`],
    ['openssl passwd -6', (x) => `openssl passwd -6 '${x}'`],
    ['openssl passwd -salt', (x) => `openssl passwd -1 -salt ab12 ${x}`],
    ['rabbitmqctl add_user', (x) => `rabbitmqctl add_user shop ${x}`],
    ['rabbitmqctl -n add_user', (x) => `rabbitmqctl -n rabbit@h add_user shop '${x}'`],
    ['rabbitmqctl change_password', (x) => `rabbitmqctl change_password shop ${x}`],
    ['ldappasswd -s', (x) => `ldappasswd -x -D cn=admin,dc=x -W -s ${x} uid=u,dc=x`],
    ['an inline redis AUTH', (x) => `redis-cli -h h AUTH ${x}`],
    ['an inline redis AUTH with a user', (x) => `redis-cli -h h AUTH default ${x}`],
    // Code.
    ['IDENTIFIED BY', (x) => `ALTER USER 'root'@'localhost' IDENTIFIED BY '${x}';`],
    [
      'IDENTIFIED WITH ... BY',
      (x) => `CREATE USER shop IDENTIFIED WITH mysql_native_password BY "${x}";`,
    ],
    ['ConvertTo-SecureString', (x) => `$pw = ConvertTo-SecureString '${x}' -AsPlainText -Force`],
    [
      'ConvertTo-SecureString -String',
      (x) => `ConvertTo-SecureString -String "${x}" -AsPlainText -Force`,
    ],
    [
      'a password piped into ConvertTo-SecureString',
      (x) => `$sec = '${x}' | ConvertTo-SecureString -AsPlainText -Force`,
    ],
    ['expect send', (x) => `expect "password:"; send "${x}\\r"`],
    ['expect send on the next line', (x) => `expect "Password:"\nsend -- "${x}\\n"`],
    ['expect { send }', (x) => `expect "assword:" { send "${x}\\r" }`],
    // Two the retest's probe found next to the list: a login pair under a Credentials column, and
    // `password set:`.
    ['a Credentials column', (x) => `| Host | Credentials |\n|---|---|\n| host-a | root / ${x} |`],
    [
      'a DB Credentials column, user:X',
      (x) => `| Host | DB Credentials |\n|---|---|\n| db | shop_app:${x} |`,
    ],
    [
      'a Creds column in backticks',
      (x) => `| Host | Creds |\n|---|---|\n| host-a | \`root / ${x}\` |`,
    ],
    [
      'a Credentials column, no outer pipes',
      (x) => `Host | Credentials\n--- | ---\nhost-a | admin / ${x}`,
    ],
    ['a Credentials row', (x) => `| Host | host-a |\n| Credentials | root / ${x} |`],
    ['password set:', (x) => `root password set: ${x}`],
    ['Password changed:', (x) => `Password changed: ${x}`],
    ['**Password reset:**', (x) => `**Password reset:** ${x}`],
    ['password updated: "X"', (x) => `admin password updated: "${x}"`],
  ];
  for (const [place, wrap] of places) {
    it.each(round4)(`%s, ${place}`, (_name, shape) => {
      for (const value of [typed(), symbol()]) {
        const text = wrap(shape(value));
        const out = tool(text);
        expect(out.text).not.toContain(value);
        expect(out.found.secret).toBeGreaterThan(0);
        if (place !== 'as text') JSON.parse(out.text);
        expect(tool(out.text).found).toEqual({});
      }
    });
  }

  it('masks only the password', () => {
    const value = typed();
    const mask = '[redacted:secret]';
    for (const [shape, masked] of [
      [`echo '${value}' | sudo --stdin true`, `echo '${mask}' | sudo --stdin true`],
      [`sudo -S true <<EOF\n${value}\nEOF`, `sudo -S true <<EOF\n${mask}\nEOF`],
      [
        `Host | Password\n--- | ---\nhost-a | ${value}`,
        `Host | Password\n--- | ---\nhost-a | ${mask}`,
      ],
      [`the passwords are ${value} and ${value}`, `the passwords are ${mask} and ${mask}`],
      [`ipmitool -U admin -P ${value} power on`, `ipmitool -U admin -P ${mask} power on`],
      [`7z a -p${value} out.7z`, `7z a -p${mask} out.7z`],
      [`http -a admin:${value} GET h`, `http -a admin:${mask} GET h`],
      [`expect "assword:"; send "${value}\\r"`, `expect "assword:"; send "${mask}\\r"`],
    ]) {
      expect(tool(shape ?? '').text).toBe(masked);
    }
  });

  // A bare word of the language's own letters after a name and its verb stays (`parola e greșită`);
  // quoted, it is a password, as before DEV-17895.
  for (const [place, wrap] of places) {
    it.each([
      ['пароль это "секрет"', 'секрет'],
      ['Das Passwort ist "Grüße"', 'Grüße'],
      ['hasło to `Zażółć`', 'Zażółć'],
    ])(`masks a quoted word of another language, %s, ${place}`, (text, word) => {
      const out = tool(wrap(text));
      expect(out.text).not.toContain(word);
      expect(out.text).not.toContain(JSON.stringify(word).slice(1, -1));
      expect(out.found.secret).toBeGreaterThan(0);
    });
  }

  it.each([
    // The keep cases of every round, next to the new rules.
    ['a git hash', `commit ${'0123456789abcdef'.repeat(2)}01234567\nAuthor: a <a@b.example.test>`],
    ['a path', 'cd /srv/app-2/releases/current && ls'],
    ['a UUID', 'session 0b6a1e1e-1111-4222-8333-444455556666 started'],
    ['a ticket id after pass', 'first pass: DEV-14127\n| pass | DEV-14127 |'],
    ['PASS lines', '--- PASS: TestParse (0.00s)\nPASS: test_foo'],
    ['a Pass column', '| Test | Pass | Hash |\n|---|---|---|\n| test_login | yes | 3f2a1b |'],
    [
      'a Pass column with no outer pipes',
      'Test | Pass | Time\n--- | --- | ---\ntest_a | ✓ | 0.12s',
    ],
    ['a pipeless table that names no password', 'Host | User\n--- | ---\nhost-a | r00t-2'],
    ['a pipeless password column of notes', 'User | Password\n--- | ---\nadmin | see 1Password'],
    ['a Pwd column of paths', '| Step | Pwd |\n|---|---|\n| build | /srv/app-2 |'],
    ['a Password (...) column of words', '| Field | Password (required) |\n|---|---|\n| a | yes |'],
    ['a pipe and a rule that are no table', 'a | b\n---\nc | d1x9'],
    ['sudo -S from a variable', 'sudo -S true <<EOF\n$PW\nEOF\necho "$PW" | sudo --stdin true'],
    ['a here-document for another command', 'sudo tee /etc/x <<EOF\nline-2\nEOF'],
    ['--password-stdin from a file', 'cat pw.txt | docker login -u ci --password-stdin r'],
    ['--password-stdin from a variable', 'echo "$TOKEN" | docker login --password-stdin r'],
    [
      'a prompt with words after it',
      "Password for 'admin': must be changed\npw for each user: none",
    ],
    ['pwd for a path', 'pwd for the repo: /srv/app-2'],
    ['pw with words', 'admin pw reset; pw 2 of 3; the pw field'],
    [
      'plural names with no password',
      'passwords: 3\npasswords: string[]\nthe passwords are hashed',
    ],
    ['plural words', 'Passwords are case-sensitive; passwords: must match'],
    ['German words', 'Das Passwort lautet wie folgt'],
    ['Romanian words', 'parola de la server e greșită; parola pentru root este schimbată'],
    ['unzip -p (a pipe)', 'unzip -p a.zip f.txt; zip -r out.zip dir; gzip -P 1 x'],
    ['a zip file before -P', 'python3 make.py out.zip -P 8080'],
    ['7z with no password', '7z a -p out.7z f; 7z x a.7z -o/tmp/out'],
    [
      'http with no password',
      'http -a admin https://h.example.test; http://h.example.test -a b:c1d2',
    ],
    ['openssl with a key file', 'openssl enc -d -aes-256-cbc -kfile k.txt; openssl passwd -stdin'],
    ['openssl -k from a variable', 'openssl enc -aes-256-cbc -k "$PASS" -in a'],
    ['rabbitmqctl with no password', 'rabbitmqctl list_users; rabbitmqctl add_user shop'],
    ['ipmitool with no password', 'ipmitool -I lanplus -H h -U admin -E chassis status'],
    ['net use that asks', 'net use \\\\h\\share /user:admin *; net use Z: /delete'],
    ['net use that asks before /user:', 'net use Z: \\\\h\\share * /user:admin'],
    ['redis AUTH from a variable', 'redis-cli -h h AUTH "$REDIS_PASSWORD"'],
    ['ConvertTo-SecureString from a variable', 'ConvertTo-SecureString $plain -AsPlainText -Force'],
    ['expect send from a variable', 'expect "assword:"; send "$pw\\r"'],
    ['expect in a test', "expect(password).toBe('x'); send(req)"],
    ['identified by in prose', 'the bug was identified by DEV-14566 and by Marta'],
    [
      'a Credentials column that holds no password',
      '| Host | Credentials |\n|---|---|\n| a | see 1Password |\n| b | root / SSH key |\n| c | n/a |\n| d | root / $DB_PW |\n| e | https://vault.example.test/x |\n| f | root / (vault) |',
    ],
    [
      'a Credentials row of words',
      '| Credentials | root / SSH key |\n| Credentials | in the vault |',
    ],
    [
      'the date a password was set',
      'password changed: 2026-11-27\npassword set: 2026-11-27T10:00:00Z\nPassword reset: 27-11-2026',
    ],
    [
      'a password set: of words',
      'password set: yes\npassword reset: required\npassword changed: 12:30:45\npassword set: /etc/shadow',
    ],
  ])('keeps %s', (_name, text) => {
    expect(tool(text)).toEqual(redact(text));
  });

  // The 27 texts take 2 seconds together on a loaded machine, 6 on a loaded CI runner and 36 on one core
  // shared with three busy loops, so vitest's 30-second default would be a bound on their sum again.
  it('reads long hostile text in linear time', () => {
    expectEachReadInLinearTime([
      `Password | x\n${' '.repeat(100_000)}x`,
      `Password | x\n--- |${' '.repeat(100_000)}x`,
      `Password | x\n--- | ---\n${'a | b\n'.repeat(30_000)}`,
      `pw | x\n${'\t9'.repeat(50_000)}`,
      `Password | x\n${'--- | '.repeat(30_000)}`,
      'echo x | sudo --stdin '.repeat(10_000),
      'sudo -S x <<'.repeat(20_000),
      'password for '.repeat(20_000),
      'pw for a '.repeat(20_000),
      'passwords: a1b2, '.repeat(20_000),
      'parola de '.repeat(30_000),
      'ipmitool -U a '.repeat(20_000),
      'http -a '.repeat(30_000),
      'openssl passwd -1 '.repeat(20_000),
      'rabbitmqctl -n a '.repeat(20_000),
      'redis-cli AUTH a '.repeat(20_000),
      'expect "password:"; '.repeat(20_000),
      'ConvertTo-SecureString '.repeat(20_000),
      `x passwd ${'<'.repeat(200_000)}`,
      `stdin ${'<<<x'.repeat(50_000)}`,
      `${'sudo -S x <<E '.repeat(15)}\n${'a'.repeat(200_000)}`,
      `${'net use \\\\h\\s '.repeat(20_000)}/user:a`,
      `${"'x' ".repeat(50_000)}| ConvertTo-SecureString -AsPlainText`,
      '| Credentials | '.repeat(30_000),
      `| Credentials |\n|---|\n| a${' '.repeat(100_000)}/ b`,
      `| Credentials |\n|---|\n| ${'a'.repeat(100_000)} |`,
      'password set: password changed: '.repeat(10_000),
    ]);
  }, 300_000);
});

describe('a text that is masked already', () => {
  const kinds = ['secret', 'email', 'phone', 'card', 'iban', 'ssn'];
  const value = typed();

  it.each(kinds)('stays as it is where [redacted:%s] stands for a user and a password', (kind) => {
    const mask = `[redacted:${kind}]`;
    for (const [, wrap] of contexts) {
      for (const command of [`curl -u ${mask} https://a.test`, `http -a '${mask}' GET a.test`]) {
        expect(tool(wrap(command))).toEqual({ text: wrap(command), found: {} });
      }
      // The gitleaks rule for curl takes the quotes too, and is done then.
      expect(tool(wrap(`curl -u "${mask}" https://a.test`)).text).not.toContain('[redacted:[');
    }
  });

  it('still has a password beside a mask taken out', () => {
    for (const user of kinds.map((kind) => `[redacted:${kind}]`)) {
      expect(tool(`curl -u ${user}:${value} https://a.test`).text).not.toContain(value);
      expect(tool(`curl -u ${user}${value} https://a.test`).text).not.toContain(value);
    }
  });
});
