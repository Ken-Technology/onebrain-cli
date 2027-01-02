// Steps 7 to 10 of the hardening acceptance test (AMEM-102): the write and search limits of an
// agent key, no limit for a person on REST, and the file cap. Each step that needs a key mints a
// fresh one of b-claude, so one step's counts never reach the next.
import { createOneBrain, type Message, toTranscript } from '@useonebrain/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postSession, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('hardening: limits (steps 7 to 10, and 10a)', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let bClaude = '';
  const as = (token: string) => rest(stack, token);
  const seconds = (n: number) => `${n} ${n === 1 ? 'second' : 'seconds'}`;

  /** A fresh key of b-claude, minted at run time: the key and its id. */
  const freshKey = async (): Promise<{ key: string; keyId: string }> => {
    const minted = await as(tokens.b).post(`agents/${bClaude}/keys`, {});
    expect(minted.status).toBe(201);
    return { key: minted.body.key, keyId: minted.body.keyId };
  };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    // setupKenso makes no agent: b@test makes b-claude, as 02-kenso.test.ts does.
    const agent = await as(tokens.b).post('agents', { name: 'b-claude', owner: 'b@test' });
    expect(agent.status).toBe(201);
    bClaude = agent.body.id;
  });
  afterAll(() => stack?.stop());

  it('7. with a key of b-claude, 60 writes pass and the 61st is 429 too_many_requests with Retry-After, audited once', async () => {
    const kb = await freshKey();
    for (let i = 1; i <= 60; i++) {
      const reply = await as(kb.key).post('memories', { text: `Limit check note number ${i}` });
      expect([i, reply.status]).toEqual([i, 201]);
    }
    const refused = await as(kb.key).post('memories', { text: 'Limit check note number 61' });
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({
      code: 'too_many_requests',
      kind: 'write',
      limit: 60,
    });
    const retryAfter = Number(refused.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(refused.body.error.retryAfterSeconds).toBe(retryAfter);
    expect(refused.body.error.message).toBe(
      `This key is over its limit of 60 writes a minute. Try again in ${seconds(retryAfter)}.`,
    );
    const audit = await as(tokens.admin).get('audit?action=key.rate_limited');
    expect(audit.status).toBe(200);
    expect(audit.body.data).toHaveLength(1);
    expect(audit.body.data[0]).toMatchObject({
      action: 'key.rate_limited',
      resourceKind: 'agent_key',
      outcome: 'denied',
      detail: { keyId: kb.keyId, kind: 'write', limit: 60 },
    });
  }, 120_000);

  it('8. with a fresh key of b-claude, 120 searches pass and the 121st is 429 with kind search', async () => {
    const kb = await freshKey();
    for (let i = 1; i <= 120; i++) {
      const reply = await as(kb.key).post('search', { query: `acme renewal ${i}` });
      expect([i, reply.status]).toEqual([i, 200]);
    }
    const refused = await as(kb.key).post('search', { query: 'acme renewal 121' });
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({
      code: 'too_many_requests',
      kind: 'search',
      limit: 120,
    });
    expect(refused.body.error.message).toMatch(
      /^This key is over its limit of 120 searches a minute\. Try again in \d+ seconds?\.$/,
    );
  }, 180_000);

  it('9. b@test, with no agent key, sends 61 writes and all 61 pass', async () => {
    for (let i = 1; i <= 61; i++) {
      const reply = await as(tokens.b).post('memories', { text: `Person note number ${i}` });
      expect([i, reply.status]).toEqual([i, 201]);
    }
  }, 120_000);

  it('10. a@test writes me/big.md: 1,000,001 bytes is 413 file_too_large with both sizes, 1,000,000 bytes is 200', async () => {
    const over = await as(tokens.a).put('files', {
      path: 'me/big.md',
      body: 'a'.repeat(1_000_001),
      baseVersion: 0,
    });
    expect(over.status).toBe(413);
    expect(over.body.error).toEqual({
      code: 'file_too_large',
      message: 'The file is 1000001 bytes. The largest file this server stores is 1000000 bytes.',
      sizeBytes: 1000001,
      maxBytes: 1000000,
    });
    const fits = await as(tokens.a).put('files', {
      path: 'me/big.md',
      body: 'a'.repeat(1_000_000),
      baseVersion: 0,
    });
    expect(fits.status).toBe(200);
    expect(fits.body).toMatchObject({ path: 'me/big.md', version: 1 });
  }, 60_000);

  it('10a. a@test posts a session: 8,000,001 bytes is 413 source_too_large with both sizes and stores nothing, 8,000,000 bytes is 201', async () => {
    const count = async () =>
      Number((await stack.adminSql`select count(*) as n from source_items`)[0]?.n);
    const before = await count();
    const over = await postSession(stack, tokens.a, 'a'.repeat(8_000_001), { private: true });
    expect(over.status).toBe(413);
    expect(over.body.error).toEqual({
      code: 'source_too_large',
      message:
        'The source is 8000001 bytes. The largest source this server stores is 8000000 bytes.',
      sizeBytes: 8_000_001,
      maxBytes: 8_000_000,
    });
    expect(await count()).toBe(before);
    const fits = await postSession(stack, tokens.a, 'a'.repeat(8_000_000), { private: true });
    expect(fits.status).toBe(201);
    expect(fits.body).toMatchObject({ visibility: 'private', duplicate: false });
    expect(await count()).toBe(before + 1);
  }, 120_000);

  it('10b. the SDK captures a conversation over the 16 MB a request may carry, whole and in parts: at once from a server that says its cap, and after its refused post from one that does not (DEV-35560)', async () => {
    /** About 18 MB of plain words: over the request body limit, so the server refuses it unread. */
    const conversation = (word: string): Message[] =>
      Array.from({ length: 20_000 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `${word} turn ${i % 10} `.repeat(70),
      }));
    /** What the server holds of the capture `ref`, its parts joined in order. */
    const held = async (ref: string) => {
      const rows = await stack.adminSql`
        select id, workspace_id, external_ref, content_enc from source_items
         where external_ref like ${`${ref}#part-%`}`;
      const parts = await Promise.all(
        rows.map(async (row) => ({
          n: Number(String(row.external_ref).split('#part-')[1]),
          text: await stack.decrypt(
            row.workspace_id,
            'source_items.content_enc',
            row.id,
            row.content_enc,
          ),
        })),
      );
      return parts.sort((x, y) => x.n - y.n).map((part) => part.text);
    };
    /** An SDK client that notes each request, and with `old` hides the capture settings (404). */
    const client = (old: boolean) => {
      const requests: string[] = [];
      const brain = createOneBrain({
        url: stack.url,
        apiKey: tokens.a,
        workspace: 'kenso',
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const route = `${request.method} ${new URL(request.url).pathname.split('/').at(-1)}`;
          requests.push(route);
          if (old && route === 'GET config') {
            return Response.json({ error: { code: 'not_found', message: 'No' } }, { status: 404 });
          }
          return fetch(request);
        },
      });
      return { brain, requests };
    };

    // A server that says its cap: one question, then the three parts, and no post of the whole.
    const first = conversation('alpha');
    const size = Buffer.byteLength(toTranscript(first));
    expect(size).toBeGreaterThan(16 * 1024 * 1024);
    const asks = client(false);
    const stored = await asks.brain.capture({ messages: first, ref: 'long-1', private: true });
    // The first post is one blank source, refused and never stored: its answer names the rules the
    // server masks by, so the conversation is masked whole before it is cut (DEV-37367).
    expect(asks.requests).toEqual(['GET config', ...Array(4).fill('POST sources')]);
    expect(stored.map((source) => source.duplicate)).toEqual([false, false, false]);
    const parts = await held('long-1');
    expect(parts.map((part) => Buffer.byteLength(part) <= 8_000_000)).toEqual([true, true, true]);
    expect(parts.join('') === toTranscript(first)).toBe(true);

    // One that does not: the whole is refused unread, a probe of spaces half as long gets the cap
    // (413 source_too_large), and the same three parts follow.
    const second = conversation('bravo');
    const older = client(true);
    const again = await older.brain.capture({ messages: second, ref: 'long-2', private: true });
    expect(older.requests).toEqual(['GET config', ...Array(5).fill('POST sources')]);
    expect(again).toHaveLength(3);
    expect((await held('long-2')).join('') === toTranscript(second)).toBe(true);
  }, 300_000);
});
