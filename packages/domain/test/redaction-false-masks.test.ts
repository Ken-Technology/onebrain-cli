import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// DEV-34294, the check of what a captured session's masking hid for nothing: a git remote, and hashes
// that say by how they are written that they are one, with no secret's name before them. Beside each
// stands what looks like it and is a secret, which still goes. A policy's year and a variable's name
// after `password` go too: nobody can tell `Default(2024)` or `$Session2Id` from a password there.

const HEX = '9b2c1f0e7d6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c';
const hex = (length: number) => HEX.repeat(2).slice(0, length);
const B64 =
  'Oo0REFV59rz3gfJNKQiBlwfHaSESl1pcGyABQsnnIfWOFt6JNj5gCog2U6MLZlS5NNeqCYQx2aGQmxYlUa9wXkT4b';

const inClaude = (text: string) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: text }] } });
const inCodex = (text: string) =>
  JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call_output', output: JSON.stringify({ output: text }) },
  });
/** What goes up of a text: as it is, and on a line of its own in the two clients' records. */
const sent = (text: string): string[] => {
  const lines = `first line\n${text}\nlast line`;
  const tool = (written: string) => redact(written, { toolOutput: true }).text;
  return [
    tool(text),
    JSON.parse(tool(inClaude(lines))).message.content[0].content.split('\n')[1],
    JSON.parse(JSON.parse(tool(inCodex(lines))).payload.output).output.split('\n')[1],
  ];
};

describe('stays', () => {
  it.each([
    'git clone git@github.com:Globex-Corp/acme-app.git',
    'origin\tgit@github.com:Globex-Corp/acme-app.git (fetch)',
    'git clone ssh://git@github.com:22/Globex-Corp/acme-app.git',
    'Hi! ssh -T git@github.com',
    'git remote add box git@code.example.org:infra/deploy.git',
    `docker pull ghcr.io/org/app:1.4.2@sha256:${HEX}`,
    `sha256:${HEX}`,
    `sha512:${hex(128)}`,
    `sha1:${hex(40)}`,
    `integrity: sha512-${B64.slice(0, 86)}==`,
    `image: ghcr.io/org/app:sha-${hex(40)}`,
    `commit ${hex(40)}`,
    `trace_id=${hex(32)} span_id=00f067aa0ba902b7`,
    `{"traceId":"${hex(32)}"}`,
    `traceparent: 00-${hex(32)}-00f067aa0ba902b7-01`,
    // A name with one of those words in it, and one that the hash does not belong to
    `docker pull quay.io/keycloak/keycloak:24.0@sha256:${HEX}`,
    `docker run -d org/token-service@sha256:${HEX}`,
    `docker run -d org/token-service@sha1:${hex(40)}`,
    `{"name":"js-tokens","digest":"sha1:${hex(40)}"}`,
    `KEYCLOAK_IMAGE=keycloak@sha256:${HEX}`,
    `{"level":"warn","msg":"token expired","trace_id":"${hex(32)}"}`,
    `{"node_modules/js-tokens":{"version":"4.0.0","integrity":"sha512-${B64.slice(0, 86)}=="}}`,
  ])('%s', (text) => {
    expect(sent(text)).toEqual([text, text, text]);
  });
});

describe('still goes', () => {
  const MASK = '[redacted:secret]';
  it.each([
    ['a word and a year', 'password: ?', 'Winter(2024)'],
    ['a `$` value with a word in it', 'password=?', '$Zebra7Lampe'],
    ['a random `$` value that ends as a name does', 'password=?', '$Xk9mQ2zId'],
    ['64 digits with no word before them', 'the value ? came back', HEX],
    ['64 digits after another word', 'signing:?', HEX],
    ['32 digits after `sha256:`, which has 64', 'sha256:?', hex(32)],
    ['a digest that is a password', 'password: "?"', `sha256:${HEX}`],
    ['32 digits that are no trace id', 'account ? is set', hex(32)],
    ['a commit behind a key prefix', 'using ? here', `sk-${hex(40)}`],
    // What an earlier version masked, and nobody can tell from a password
    [
      'a word of a policy and a year',
      'The password is ? by the policy document.',
      'Required(2024)',
    ],
    ['such a word with a sign behind it', 'password=?', 'Default(2024)!'],
    ["a variable's name of words", 'password=?', '$Session2Id'],
    ['a word and a number that end as a name does', 'password=?', '$Berlin24Mode'],
  ])('%s', (_name, shape, value) => {
    const masked = shape.replace('?', () => MASK);
    expect(sent(shape.replace('?', () => value))).toEqual([masked, masked, masked]);
  });

  // A key that was given the look of a hash: the name before it says what it is.
  it.each([
    'API_KEY=sha256:?',
    'export ENCRYPTION_KEY=sha256:?',
    '"signingKey": "sha256:?"',
    'apikey: sha256:?',
    'token: sha256:?',
    'Authorization: Bearer sha256:?',
    'X-Secret: org/app@sha256:?',
    'the client secret for staging, in hex: sha256:?',
    'DB_PASS_HASHED: sha256:?',
    '{"name":"API_TOKEN","value":"sha256:?"}',
  ])('a hash behind the name of a secret: %s', (shape) => {
    const masked = shape.replace('?', MASK);
    expect(sent(shape.replace('?', HEX))).toEqual([masked, masked, masked]);
  });

  it.each([
    ['secret = "?"', `sha256-${B64.slice(0, 43)}=`],
    ['the deploy key ? is new', `sha-${hex(40)}`],
    ['api_token: ?', `sha512-${B64.slice(0, 86)}==`],
    ['bearer ?', `sha384-${B64.slice(0, 64)}`],
    ['X-Auth: sha256:?', HEX],
    ['API_KEY=trace_id: ?', hex(32)],
    ['TOKEN=sha1:?', hex(40)],
    ['"signingKey": "sha1:?"', hex(40)],
    ['Authorization: Bearer sha1:?', hex(40)],
  ])('and in the other ways to write one: %s', (shape, value) => {
    const masked = shape.replace('?', MASK);
    expect(sent(shape.replace('?', value))).toEqual([masked, masked, masked]);
  });

  it('a hash alone on its line, when the line above names a secret', () => {
    const text = (value: string) =>
      `HMAC secret (hex), for the webhook:\nsha256:${value}\nthat is all`;
    for (const wrap of [(one: string) => one, inClaude, inCodex]) {
      expect(redact(wrap(text(HEX)), { toolOutput: true }).text).toBe(wrap(text(MASK)));
    }
    const other = `the key was rotated\ndocker pull app@sha256:${HEX}`;
    for (const wrap of [(one: string) => one, inClaude, inCodex]) {
      expect(redact(wrap(other), { toolOutput: true }).text).toBe(wrap(other));
    }
  });

  it.each([
    'write to git@example.com for access',
    'nina.git@github.com',
    'nina@github.com:org/repo',
  ])('an address of a person or a mailbox: %s', (text) => {
    for (const line of sent(text)) expect(line).toContain('[redacted:email]');
  });
});

it('a file and a memory are masked as before: only a source keeps a git remote', () => {
  expect(redact('git clone git@github.com:org/repo.git').text).toBe(
    'git clone [redacted:email]:org/repo.git',
  );
});

// DEV-32571: where a web address goes on behind it, a commit's SHA in a text that says "sourcegraph"
// is no token, and neither is base64 after `EAAA`: those two rules end a key where gitleaks does.
it.each([
  `sourcegraph links to https://github.com/org/repo/commit/${hex(40)}/checks`,
  `see sourcegraph: https://example.com/org/repo/-/blob/${hex(40)}#L12`,
  `src: url(data:font/woff2;base64,d09GMgAB/EAAA${B64.slice(0, 30)}/${B64.slice(30, 60)})`,
  `src: url(data:font/woff2;base64,d09GMgAB/EAAA${B64.slice(0, 30)}+${B64.slice(30, 60)}==)`,
])('a memory keeps %s', (text) => {
  expect(redact(text).text).toBe(text);
});
