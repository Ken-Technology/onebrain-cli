import { describe, expect, it } from 'vitest';
import { INLINE_MAX, redactAsync } from '../src/redaction/async.ts';
import { redact } from '../src/redaction/index.ts';
import { sessionLines } from './redaction/session-text.ts';

// DEV-14127. A source (a captured session or an uploaded text) is masked with the tool-output
// rules too: a password after sshpass, a password flag, mysql's -p or a password name, in any
// entropy and in prose, a cookie header, and a long machine-made hex or base64 run. Before, each
// of these was stored as written. Every value here is built at run time from parts or from a
// seeded generator, so no whole secret sits in this file and every run reads the same text.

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
const next = random(14127);
const from = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE64 = `${ALNUM}+/`;

/** The text masked as a source is. A session is masked on its machine first: twice is as once. */
const tool = (text: string) => {
  const once = redact(text, { toolOutput: true });
  if (text.length < 100_000) expect(redact(once.text, { toolOutput: true }).text).toBe(once.text);
  return once;
};
/** A Claude Code tool call whose command is `command`, as JSON writes it. */
const call = (command: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', input: { command } }] },
  });

const alnum16 = from(ALNUM, 16);
const letters16 = from(LETTERS, 16);
const weak = ['Summer', 'ab', '2026!'].join('');
const pin = ['hunter', '42'].join('');
const hex64 = from('0123456789abcdef', 64);
const hex32 = from('0123456789abcdef', 32);
const base64 = `${from(BASE64, 42)}=`;
const session = from(ALNUM, 86);
const gitSha = ['3f1c9a7e2b4d6f80', '91a2b3c4d5e6f708', '192a3b4c'].join('');

describe('the tool-output rules mask what the gitleaks rules let through', () => {
  it.each([
    ['sshpass -p, quoted', `sshpass -p '${alnum16}' ssh root@host.example.test`, alnum16],
    ['sshpass -p, bare, after another option', `sshpass -v -p ${alnum16} scp a b:`, alnum16],
    ['SSHPASS in the environment', `SSHPASS=${weak} sshpass -e ssh host`, weak],
    ['a password in a sentence', `the admin password is ${alnum16} for now`, alnum16],
    [
      'a password of letters only in a sentence',
      `the admin password is ${letters16} for now`,
      letters16,
    ],
    ['a password that was given', `The password was ${weak}, change it`, weak],
    ['a low-entropy password in an env line', `SMTP_PASSWORD=${weak}`, weak],
    ['a low-entropy password in YAML', `db:\n  password: ${weak}\n`, weak],
    ['a password in JSON', `{"user": "app", "password": "${weak}"}`, weak],
    ['a password flag', `psql --password ${pin} -h db.example.test`, pin],
    ['a password flag with =', `tool --db-password=${pin} run`, pin],
    ['a keytool password flag', `keytool -list -storepass ${pin}`, pin],
    ["mysql's glued -p", `mysql -u root -p${pin} shop`, pin],
    ['a bare 64-character hex string', `token file holds ${hex64}`, hex64],
    ['a bare 32-character hex string', `got ${hex32} back`, hex32],
    ['a bare base64 string', `the secret is\n${base64}\n`, base64],
    ['a Cookie header', `Cookie: appSession=${session}`, session],
    ['a Set-Cookie header', `Set-Cookie: __Host-sid=${session}; Path=/; HttpOnly`, session],
    ['a cookie in a JSON header', `{"headers": {"cookie": "sid=${session}"}}`, session],
    ["curl's -b", `curl -s https://api.example.test/me -b 'sid=${session}'`, session],
    ["curl's --cookie", `curl --cookie "sid=${session}" https://api.example.test/me`, session],
  ])('%s', (_name, text, secret) => {
    expect(redact(text).text).toContain(secret);
    const out = tool(text);
    expect(out.text).not.toContain(secret);
    expect(out.found.secret).toBeGreaterThan(0);
    expect(tool(out.text).found).toEqual({});
  });

  it('masks a password in a JSON record and keeps the record JSON', () => {
    for (const command of [
      `sshpass -p "${alnum16}" ssh root@host`,
      `echo "password: ${weak}"`,
      `curl -H "Cookie: sid=${session}" https://x.example.test`,
      `echo ${hex64}`,
    ]) {
      const line = call(command);
      const out = tool(line);
      expect(out.found.secret, command).toBeGreaterThan(0);
      const parsed = JSON.parse(out.text) as {
        message: { content: { input: { command: string } }[] };
      };
      expect(parsed.message.content[0]?.input.command).toContain('[redacted:secret]');
      for (const value of [alnum16, weak, session, hex64]) expect(out.text).not.toContain(value);
    }
  });

  it('is off for a file or a memory: redact with no rules keeps each of them', () => {
    const text = [
      `sshpass -p ${alnum16} ssh h`,
      `password is ${alnum16}`,
      `Cookie: sid=${session}`,
      hex64,
    ].join('\n');
    expect(redact(text).text).toBe(text);
    expect(tool(text).found).toEqual({ secret: 4 });
  });

  // A source of one token of a few million characters, as the 8 MB limit test sends: a regex over
  // such a run ran V8's regex engine out of stack, and the upload answered 500.
  it('reads one 8 MB token without running out of stack', () => {
    const size = 8_000_000;
    const one = 'a'.repeat(size);
    expect(tool(one)).toEqual(redact(one));
    expect(tool(`${hex32}${'0123456789abcdef'.repeat(size / 16)}`).text).toBe('[redacted:secret]');
    for (const text of [
      `/${one}`,
      `sshpass -p ${one}`,
      `--password ${one}`,
      `Cookie: sid=${one}`,
      // DEV-17491: the basic auth rule's `{4,}` ran out of stack on a value of 8 MB.
      `Authorization: Basic ${one}`,
      `password=${one}`,
    ]) {
      expect(() => tool(text), text.slice(0, 12)).not.toThrow();
    }
    expect(tool(`sshpass -p ${'x'.repeat(size)}1`).text).toBe('sshpass -p [redacted:secret]');
  }, 120_000);

  it('masks a long text on a worker thread as on the calling thread', async () => {
    const long = `${sessionLines(INLINE_MAX * 2)}${call(`sshpass -p '${alnum16}' ssh h`)}\n`;
    expect(long.length).toBeGreaterThan(INLINE_MAX);
    const expected = tool(long);
    expect(expected.text).not.toContain(alnum16);
    expect(await redactAsync(long, { toolOutput: true })).toEqual(expected);
    expect(await redactAsync(long)).toEqual(redact(long));
  }, 60_000);
});

describe('the tool-output rules keep what is not a secret', () => {
  it.each([
    ['git log', `commit ${gitSha}\nAuthor: A <a@x>\n\n    Fix the parser\n`],
    ['git hashes side by side', `${gitSha} ${gitSha.split('').reverse().join('')}`],
    ['a UUID', 'session 8a7089e1-e969-4b1c-aca3-97be8a227928 ended'],
    ['a type', 'type User = { password: string; email: string }'],
    ['a schema', 'const schema = z.object({ password: z.string().min(8) })'],
    ['a lookup', 'password=os.environ["PW"]; password: process.env.DB_PASSWORD'],
    ['prose', 'The password is required, and the password was reset yesterday.'],
    [
      'references',
      ['password: $DB_PASSWORD; password: "$', '{PW}"; password: <password>'].join(''),
    ],
    ['a template', 'password: "{{ secrets.DB_PASSWORD }}"'],
    ['a placeholder word', 'password: changeme'],
    [
      'flags with no password',
      'docker login --password-stdin; pg_dump --no-password; x --password-file f',
    ],
    [
      'typed fields',
      'password: SecretStr = Field(...)\npassword: Optional[str] = None\npassword: &str',
    ],
    ['a count about passwords', 'password_min_length: 12\nPASSWORD_MAX_AGE_DAYS=90'],
    ['1Password', 'the key is in 1Password, in the shared vault'],
    ['a cookie type', 'cookie: string; cookie: req.headers.cookie'],
    ['-p in another command', 'we run mysql there; then mkdir -p src/app'],
    [
      'a URL whose path looks random',
      'https://docs.example.test/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
    ],
    ['a path', 'read /work/acme-app/packages/domain/src/redaction/tool-output.ts'],
    ['a long test name', 'test_redacts_the_password_after_an_sshpass_flag_in_a_json_record passed'],
    ['ids with a short random part', 'toolu_01XyZaBcDeFgHiJkLmNoPq req_011CVZn5yGhTqLBzh3H6Nj8R'],
    ['a run of one letter', `${'a'.repeat(1999)} and more`],
    ['a repeated hex word', `magic ${'deadbeef'.repeat(4)} end`],
  ])('%s', (_name, text) => {
    expect(tool(text)).toEqual(redact(text));
  });

  // The session readers find a message, and pair a tool call with its result, by these values
  // (loop/transcript.ts): masked, two ids would both read [redacted:secret].
  it("keeps a record's own ids, and masks an id quoted inside a message", () => {
    const id = from('0123456789abcdef', 32);
    const other = from('0123456789abcdef', 32);
    const call = `call_${from(ALNUM, 40)}`;
    const records = [
      JSON.stringify({ id, type: 'user', content: [{ text: 'Which plan is Acme on?' }] }),
      JSON.stringify({ $rewindTo: id }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: call } }),
      JSON.stringify({ parentUuid: other, tool_use_id: other, type: 'user' }),
    ].join('\n');
    expect(tool(records)).toEqual(redact(records));
    const quoted = JSON.stringify({ type: 'user', content: `the API said {"id": "${id}"}` });
    expect(tool(quoted).text).not.toContain(id);
  });
});
