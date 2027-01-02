import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from '../../src/agents/key-format.ts';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { redact } from '../../src/redaction/index.ts';
import { findOwnKeys } from '../../src/redaction/own-keys.ts';
import { type Fixture, setup } from '../improvements/fixture.ts';

// Every key here is minted by createKey at run time. None is ever written in this file.
let fx: Fixture;
const keys: string[] = [];
const span = (start: number, end: number) => ({
  start,
  end,
  kind: 'secret',
  rule: 'onebrain-agent-key',
});

beforeAll(async () => {
  fx = await setup();
  for (let i = 0; i < 100; i++) {
    keys.push((await createKey(fx.ctx, fx.asA, { agentId: fx.agentId })).key);
  }
});
afterAll(() => fx?.close());

describe('findOwnKeys', () => {
  it('matches every key createKey mints as one whole span, and keys.ts still accepts each (100 keys)', async () => {
    expect(keys).toHaveLength(100);
    for (const key of keys) {
      expect(key).toHaveLength(KEY_PREFIX.length + KEY_ID_LENGTH + 1 + KEY_SECRET_LENGTH);
      expect(findOwnKeys(key)).toEqual([span(0, key.length)]);
      expect((await authenticateAgentKey(fx.ctx, key, 'kenso', 'rest')).principalId).toBe(
        fx.agentId,
      );
    }
  });

  it('finds a key anywhere in a text, with no boundary check on either side', () => {
    const [one, two] = keys as [string, string];
    expect(findOwnKeys(`see ${one} now`)).toEqual([span(4, 4 + one.length)]);
    // Glued in front, the span starts at the prefix. Glued behind, base62 text joins the span
    // and the first other character ends it.
    expect(findOwnKeys(`x${one}abc.`)).toEqual([span(1, 1 + one.length + 3)]);
    expect(findOwnKeys(`${one},${two}`)).toEqual([
      span(0, one.length),
      span(one.length + 1, one.length + 1 + two.length),
    ]);
  });

  it('does not match what is not a key', () => {
    const key = keys[0] as string;
    const idEnd = KEY_PREFIX.length + KEY_ID_LENGTH; // where the second underscore sits
    expect(findOwnKeys(key.slice(0, -1))).toEqual([]); // a secret of 31 characters
    expect(findOwnKeys(`${key.slice(0, idEnd - 1)}${key.slice(idEnd)}`)).toEqual([]); // a key id of 11
    expect(findOwnKeys(key.replaceAll('_', '-'))).toEqual([]);
    expect(findOwnKeys(key.toUpperCase())).toEqual([]); // keys.ts refuses it too
  });
});

describe("a board's token", () => {
  it('is found as one span anywhere in a text, and masked', () => {
    const token = `obb_${'a'.repeat(43)}`;
    const text = `the board sent ${token} just now`;
    const start = text.indexOf(token);
    expect(findOwnKeys(text)).toEqual([
      { start, end: start + token.length, kind: 'secret', rule: 'onebrain-board-token' },
    ]);
    expect(findOwnKeys(token.slice(0, -1))).toEqual([]); // 42 characters
    expect(redact(text)).toEqual({
      text: 'the board sent [redacted:secret] just now',
      found: { secret: 1 },
    });
  });

  // Built at run time, as every token here: 43 characters of the token's alphabet.
  const board = (fill: string) => `obb_${fill.repeat(43).slice(0, 43)}`;
  const found = (text: string) => findOwnKeys(text).map((s) => text.slice(s.start, s.end));

  it('is masked where no letter or digit stands before it', () => {
    const token = board('aB3-_');
    for (const before of ['', ' ', '=', '"', ':', '/', '(', '\n', '_', '-', 'my_', 'Bearer ']) {
      expect(found(`${before}${token}`), JSON.stringify(before)).toEqual([token]);
    }
    // Text glued behind it joins the span, as with an agent key, and two tokens are two spans.
    expect(found(`BOARD=${token}xyz. end`)).toEqual([`${token}xyz`]);
    expect(found(`${token},${board('Zq7')}`)).toEqual([token, board('Zq7')]);
    expect(redact(`export BOARD=${token}`).text).toBe('export BOARD=[redacted:secret]');
  });

  it('leaves a word alone that merely has the prefix in it', () => {
    // A long name that ends in the same letters as the prefix, and goes on as a token could.
    const name = `knobb_${'setting_name_'.repeat(4)}`;
    expect(name.length).toBeGreaterThan(2 + 4 + 43);
    expect(findOwnKeys(`set ${name} to 4`)).toEqual([]);
    expect(redact(`set ${name} to 4`)).toEqual({ text: `set ${name} to 4`, found: {} });
    for (const before of ['x', 'Z', '7']) {
      expect(findOwnKeys(`${before}${board('aB3-_')}`), before).toEqual([]);
    }
    // A token behind such a name is still found, from its own prefix on.
    const token = board('Qw8');
    expect(found(`knobb_name-${token} end`)).toEqual([token]);
  });
});

describe('redact with One Brain agent keys', () => {
  it('masks a key as [redacted:secret] and counts it under secret, with text glued to its end masked too', () => {
    const key = keys[0] as string;
    expect(redact(`my key is ${key} ok`)).toEqual({
      text: 'my key is [redacted:secret] ok',
      found: { secret: 1 },
    });
    expect(redact(`x${key}abc ok`)).toEqual({
      text: 'x[redacted:secret] ok',
      found: { secret: 1 },
    });
  });

  it('counts a key once when a gitleaks rule finds it too, and finds nothing in its own output', () => {
    const [one, two] = keys as [string, string];
    const both = redact(`${one} and ${two}`);
    expect(both).toEqual({
      text: '[redacted:secret] and [redacted:secret]',
      found: { secret: 2 },
    });
    expect(redact(both.text)).toEqual({ text: both.text, found: {} });
    // The generic gitleaks rule already masks `token: <key>`: the two spans merge into one.
    expect(redact(`token: ${one}`)).toEqual({
      text: 'token: [redacted:secret]',
      found: { secret: 1 },
    });
  });
});
