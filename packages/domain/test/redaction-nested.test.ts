import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// DEV-34294. A Codex record holds a tool's output as JSON in a JSON string. The gitleaks rules read
// only the record and its strings, so a secret they know by its name and its quotes stood behind a
// backslash there and went up as written. Every value is built at run time from a seeded generator.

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
const next = random(34294);
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const alnum = (length: number) =>
  Array.from({ length }, () => ALNUM[Math.floor(next() * ALNUM.length)]).join('');

const codex = (text: string) =>
  JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call_output', output: JSON.stringify({ output: text }) },
  });
/** What a Codex record's tool wrote. It throws when the record or the JSON in it is broken. */
const outputOf = (line: string): string => JSON.parse(JSON.parse(line).payload.output).output;

/** The text of a Codex record that was masked as a session is: on its machine, and by the server. */
function sent(text: string): string {
  const once = redact(codex(text), { toolOutput: true }).text;
  expect(redact(once, { toolOutput: true }).text).toBe(once);
  return outputOf(once);
}

describe("in a Codex tool's output, JSON in a JSON string", () => {
  it.each([
    ['TOML', 'token = "?"\nport = 5432'],
    ['YAML', 'stringData:\n  api-token: "?"\n'],
    ['an env line', 'NODE_ENV=production\nCLIENT_SECRET="?"\n'],
    ['JSON', '{"mcpServers":{"x":{"env":{"X_TOKEN":"?"}}}}'],
    ['code', "const apiToken = '?';\nexport default apiToken;"],
  ])('masks a secret the gitleaks rules know by its name, %s', (_name, shape) => {
    const text = shape.replace('?', alnum(28));
    expect(sent(text)).toBe(shape.replace('?', '[redacted:secret]'));
  });

  it('reads JSON three deep in it', () => {
    const value = alnum(12);
    const deep = (text: string) => JSON.stringify({ a: JSON.stringify({ b: text }) });
    expect(sent(deep(JSON.stringify({ pw: value })))).toBe(
      deep(JSON.stringify({ pw: '[redacted:secret]' })),
    );
  });

  // The `n` of the line break before it read as a part of the address, or glued to the number.
  it.each([
    ['an address', 'nina@example.com', 'email'],
    ['a card', '4242424242424242', 'card'],
    ['an IBAN', 'DE89370400440532013000', 'iban'],
  ])('masks %s that starts a line, and the JSON stays JSON', (_name, value, kind) => {
    expect(sent(`to\n${value}\nend`)).toBe(`to\n[redacted:${kind}]\nend`);
  });

  it('keeps ordinary code and prose', () => {
    const text = `const { accessToken } = await res.json();\npassword: "required"\n"C:\\\\new\\\\bin"\n`;
    expect(sent(text)).toBe(text);
  });
});

it('reads a name after a backslash in a path whole, where no JSON is', () => {
  const line = JSON.stringify({ message: { content: 'C:\\nina@example.com' } });
  expect(JSON.parse(redact(line, { toolOutput: true }).text).message.content).toBe(
    'C:\\[redacted:email]',
  );
});

// A record is one line. For each match in it the rule for `api_key = ...` read the whole line again
// for its allowlist: this one took 45 seconds, and takes 2.
it('reads one long line of many keys once', () => {
  const key = () => `import { a } api_key="${alnum(24)}"`;
  const line = Array.from({ length: 30_000 }, key).join(' ');
  const started = performance.now();
  expect(redact(line).found.secret).toBeGreaterThan(25_000);
  expect(performance.now() - started).toBeLessThan(15_000);
}, 180_000);
