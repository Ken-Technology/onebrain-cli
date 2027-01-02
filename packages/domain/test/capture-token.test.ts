// Stage 4, task 96: POST transcription/token mints a short-lived Deepgram token. Against a local
// fake of Deepgram's /v1/auth/grant: no test calls Deepgram.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranscriptionToken } from '../src/capture/token.ts';
import type { Ctx } from '../src/index.ts';
import { testCaller } from './helpers.ts';

// Built at run time from parts: no key-shaped literal in the repository.
const KEY = ['deepgram', 'test', 'key', String(process.pid)].join('-');
const TOKEN = ['granted', 'token', String(process.pid)].join('-');
const LISTEN =
  '/v1/listen?model=nova-3&multichannel=true&diarize_model=latest&smart_format=true&detect_language=true';
const GRANTED = { status: 200, body: JSON.stringify({ access_token: TOKEN, expires_in: 600 }) };

type Seen = {
  method?: string;
  url?: string;
  authorization?: string;
  contentType?: string;
  body: string;
};
type Answer = { status: number; body: string } | 'hang';

/** A stand-in for Deepgram's POST /v1/auth/grant: answers what the test set, keeps each request. */
async function startFakeDeepgram() {
  const seen: Seen[] = [];
  let answer: Answer = GRANTED;
  const server = createServer(async (req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      contentType: req.headers['content-type'],
      body: await text(req),
    });
    if (answer === 'hang') return; // never answers: the caller's timeout ends it
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    answer(next: Answer) {
      answer = next;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let app: ReturnType<TestDatabase['connect']>; // onebrain_app
let fake: Awaited<ReturnType<typeof startFakeDeepgram>>;
let lines: string[] = [];
const id = {} as Record<'org' | 'kenso' | 'ed' | 'bot', string>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
const ctx = (env: Record<string, unknown>) => ({ db: app, env }) as unknown as Ctx;
const withKey = (url = fake.url) => ctx({ DEEPGRAM_API_KEY: KEY, DEEPGRAM_URL: url });
const ed = () =>
  testCaller({ principalId: id.ed, email: 'ed@test', role: 'editor', workspaceId: id.kenso });
const bot = () =>
  testCaller({
    principalId: id.bot,
    kind: 'agent',
    email: null,
    role: 'editor',
    workspaceId: id.kenso,
    ownerPrincipalId: id.ed,
    actsAs: id.ed,
  });
const events = async () =>
  (
    await seed.execute<{ n: number }>(sql`
      select count(*)::int as n from audit_events
       where workspace_id = ${id.kenso} and action = 'transcription.token'`)
  )[0]?.n ?? 0;
const leaked = () => lines.filter((line) => line.includes(KEY) || line.includes(TOKEN));

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  app = database.connect('app');
  fake = await startFakeDeepgram();
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.kenso = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.org}, 'Kenso', 'kenso')
    returning id`);
  id.ed = await one(sql`
    insert into principals (kind, email, display_name, subject)
    values ('user', 'ed@test', 'Ed', 'sub-ed') returning id`);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.kenso}, ${id.ed}, 'editor')`);
  id.bot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ed-claude', ${id.kenso}, 'user', ${id.ed}) returning id`);
});
afterAll(async () => {
  await fake?.stop();
  await database?.drop(); // closes every pool
});
beforeEach(() => {
  fake.seen.length = 0;
  fake.answer(GRANTED);
  lines = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

describe('createTranscriptionToken', () => {
  it('answers not_found without DEEPGRAM_API_KEY, and asks Deepgram nothing', async () => {
    await expect(
      createTranscriptionToken(ctx({ DEEPGRAM_URL: fake.url }), ed()),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.seen).toEqual([]);
  });

  it('refuses an agent key before asking Deepgram', async () => {
    await expect(createTranscriptionToken(withKey(), bot())).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(fake.seen).toEqual([]);
  });

  it('refuses a key without the remember scope before asking Deepgram', async () => {
    await expect(
      createTranscriptionToken(withKey(), { ...ed(), scopes: ['read', 'write'] }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
    expect(fake.seen).toEqual([]);
  });

  it('asks Deepgram once for a 600-second token and answers it with the listen address', async () => {
    const before = Date.now();
    const count = await events();
    const answer = await createTranscriptionToken(withKey(`${fake.url}/`), ed());
    const after = Date.now();
    expect(answer).toEqual({
      token: TOKEN,
      expiresAt: expect.any(String),
      listenUrl: `${fake.url}${LISTEN}`,
    });
    expect(Date.parse(answer.expiresAt)).toBeGreaterThanOrEqual(before + 600_000);
    expect(Date.parse(answer.expiresAt)).toBeLessThanOrEqual(after + 600_000);
    expect(fake.seen).toEqual([
      {
        method: 'POST',
        url: '/v1/auth/grant',
        authorization: `Token ${KEY}`,
        contentType: 'application/json',
        body: '{"ttl_seconds":600}',
      },
    ]);
    expect(await events()).toBe(count + 1);
    const [event] = await seed.execute<Record<string, unknown>>(sql`
      select actor_principal_id as actor, resource_kind as kind, resource_id as resource, detail
        from audit_events
       where workspace_id = ${id.kenso} and action = 'transcription.token'
       order by occurred_at desc limit 1`);
    expect(event).toEqual({
      actor: id.ed,
      kind: 'workspace',
      resource: id.kenso,
      detail: { ttlSeconds: 600 },
    });
    expect(leaked()).toEqual([]);
  });

  it('keeps the shorter lifetime when Deepgram grants less than asked', async () => {
    fake.answer({ status: 200, body: JSON.stringify({ access_token: TOKEN, expires_in: 30 }) });
    const before = Date.now();
    const answer = await createTranscriptionToken(withKey(), ed());
    expect(Date.parse(answer.expiresAt)).toBeGreaterThanOrEqual(before + 30_000);
    expect(Date.parse(answer.expiresAt)).toBeLessThanOrEqual(Date.now() + 30_000);
  });

  it.each([
    ['grants more than asked', { access_token: TOKEN, expires_in: 3600 }],
    ['names no lifetime', { access_token: TOKEN }],
    ['names a lifetime that is not a positive number', { access_token: TOKEN, expires_in: 0 }],
  ])('never promises more than 600 seconds when Deepgram %s', async (_name, body) => {
    fake.answer({ status: 200, body: JSON.stringify(body) });
    const before = Date.now();
    const answer = await createTranscriptionToken(withKey(), ed());
    expect(Date.parse(answer.expiresAt)).toBeGreaterThanOrEqual(before + 600_000);
    expect(Date.parse(answer.expiresAt)).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  it.each([
    ['refuses the key', { status: 401, body: '{"err_code":"INVALID_AUTH"}' }],
    ['refuses the role', { status: 403, body: '{}' }],
    ['is rate limited', { status: 429, body: '{}' }],
    ['fails', { status: 500, body: 'Internal error' }],
    ['answers no token', { status: 200, body: '{"expires_in":600}' }],
    ['answers an empty token', { status: 200, body: '{"access_token":"","expires_in":600}' }],
    ['answers no JSON', { status: 200, body: 'not json' }],
  ])('answers busy and records nothing when Deepgram %s', async (_name, answer) => {
    fake.answer(answer);
    const count = await events();
    await expect(createTranscriptionToken(withKey(), ed())).rejects.toMatchObject({
      code: 'busy',
      message: 'Transcription is not available right now. Try again in a minute.',
    });
    expect(fake.seen).toHaveLength(1);
    expect(await events()).toBe(count);
    expect(leaked()).toEqual([]);
  });

  it('logs a refused key at error level, by its status alone', async () => {
    fake.answer({ status: 401, body: '{}' });
    await expect(createTranscriptionToken(withKey(), ed())).rejects.toMatchObject({ code: 'busy' });
    const errors = vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
    expect(errors).toEqual([expect.stringContaining('"status":401')]);
    expect(errors[0]).toContain('DEEPGRAM_API_KEY');
  });

  it('answers busy when Deepgram does not answer within 10 seconds', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(50));
    fake.answer('hang');
    const count = await events();
    await expect(createTranscriptionToken(withKey(), ed())).rejects.toMatchObject({ code: 'busy' });
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(await events()).toBe(count);
    expect(leaked()).toEqual([]);
  });

  it('answers busy when nothing listens at DEEPGRAM_URL', async () => {
    await expect(
      createTranscriptionToken(withKey('http://127.0.0.1:9'), ed()),
    ).rejects.toMatchObject({ code: 'busy' });
  });

  it('answers busy when Deepgram redirects, and follows nothing', async () => {
    const elsewhere = await startFakeDeepgram();
    try {
      const redirecting = createServer((req, res) => {
        req.resume();
        res.writeHead(307, { location: `${elsewhere.url}/v1/auth/grant` }).end();
      });
      await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
      try {
        await expect(createTranscriptionToken(withKey(url), ed())).rejects.toMatchObject({
          code: 'busy',
        });
        expect(elsewhere.seen).toEqual([]); // the key did not follow the redirect
      } finally {
        await new Promise<void>((resolve) => redirecting.close(() => resolve()));
      }
    } finally {
      await elsewhere.stop();
    }
  });
});
