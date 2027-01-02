import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Web task 24: POST search takes mode, and each result has match, updatedAt and title. b@test
// reads nothing in clients/acme: b@test's search for a word that is only there equals a search for
// a word that is nowhere. A person outside the workspace gets what a missing workspace gets.
describe('87. search modes and the fields of a result', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const other = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
      token: tokens.admin,
    });
    if (other.code !== 0) throw new Error(other.stderr);
  });
  afterAll(() => stack?.stop());

  const find = (token: string, body: Json, workspace = 'kenso') =>
    rest(stack, token, workspace).post('search', body);
  const overviewOf = (reply: { body: Json }) =>
    reply.body.data.find((r: Json) => r.path === 'clients/acme/overview.md');

  it('words mode matches on words only and never asks for a vector', async () => {
    const reply = await find(tokens.a, { query: 'renewal', mode: 'words' });
    expect(reply.status).toBe(200);
    expect(reply.body.vector).toBe(false);
    expect(overviewOf(reply)).toMatchObject({
      kind: 'file',
      match: 'words',
      title: 'overview.md',
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/),
    });
  });

  it('hybrid, the default, says how each result matched', async () => {
    const reply = await find(tokens.a, { query: 'renewal' });
    expect(reply.status).toBe(200);
    for (const result of reply.body.data) {
      expect(['both', 'words', 'meaning']).toContain(result.match);
      expect(typeof result.title).toBe('string');
    }
    expect(overviewOf(reply)?.match).toMatch(/^(both|words)$/);
  });

  it('a search for a word only in a folder the caller cannot read equals a search for a word that is nowhere', async () => {
    for (const mode of ['words', 'hybrid']) {
      const hidden = await find(tokens.b, { query: 'renewal', mode });
      const nowhere = await find(tokens.b, { query: 'zqxwvmarker', mode });
      expect(hidden.status).toBe(200);
      expect([hidden.status, hidden.body]).toEqual([nowhere.status, nowhere.body]);
    }
  });

  it('a person outside the workspace gets what a workspace that does not exist gets', async () => {
    const outside = await find(tokens.a, { query: 'renewal', mode: 'words' }, 'other');
    const missing = await find(tokens.a, { query: 'renewal', mode: 'words' }, 'no-such-workspace');
    expect(outside.status).toBe(404);
    expect([outside.status, outside.body]).toEqual([missing.status, missing.body]);
  });

  it('refuses a mode it does not know', async () => {
    const reply = await find(tokens.a, { query: 'renewal', mode: 'fuzzy' });
    expect([reply.status, reply.body?.error?.code]).toEqual([400, 'invalid_request']);
  });
});
