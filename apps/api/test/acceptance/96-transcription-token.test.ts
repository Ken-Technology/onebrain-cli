// Stage 4 (the macOS app), task 96: POST transcription/token, the short-lived Deepgram token the
// app transcribes a recorded call with. Against a local fake of Deepgram: no test calls Deepgram.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// startStack attaches to the built image's API when this is set. The image runs without a
// Deepgram key, so the steps that need settings of their own skip there.
const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
// Built at run time from parts: no key-shaped literal in the repository.
const KEY = ['deepgram', 'acceptance', 'key', String(process.pid)].join('-');
const TOKEN = ['granted', 'acceptance', String(process.pid)].join('-');

describe('96. the transcription token (POST transcription/token)', () => {
  let stack: Stack;
  let a = '';
  beforeAll(async () => {
    stack = await startStack();
    ({ a } = await setupKenso(stack));
  }, 300_000);
  afterAll(() => stack?.stop());

  const events = async () =>
    Number(
      (
        await stack.adminSql`
          select count(*)::int as n from audit_events where action = 'transcription.token'`
      )[0]?.n,
    );

  it('POST transcription/token answers 404 on a server without DEEPGRAM_API_KEY, and the capture config says so', async () => {
    const before = await events();
    const asked = await rest(stack, a).post('transcription/token');
    expect([asked.status, asked.body.error.code]).toEqual([404, 'not_found']);
    expect((await rest(stack, a).get('capture/config')).body.transcription).toBe(false);
    expect((await rest(stack, null).post('transcription/token')).status).toBe(401);
    expect(await events()).toBe(before);
  });

  describe.skipIf(onImage)('with a key, against a local fake of Deepgram', () => {
    let server: Server;
    let up = true;
    let asked = 0;
    let app: ReturnType<typeof createApp>;
    beforeAll(async () => {
      if (!stack.ctx) throw new Error('these steps need the stack in this process');
      server = createServer((req, res) => {
        req.resume();
        asked += 1;
        if (!up || req.url !== '/v1/auth/grant') {
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: TOKEN, expires_in: 600 }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const env = { ...stack.ctx.env, DEEPGRAM_API_KEY: KEY, DEEPGRAM_URL: url };
      app = createApp({ ctx: { ...stack.ctx, env } });
    });
    afterAll(
      () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
    );

    const call = (path: string, method = 'GET', token = a) =>
      app.request(`/v1/workspaces/kenso/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      });

    it('answers a token that lives at most 600 seconds, records one event, and logs neither the key nor the token', async () => {
      const lines: string[] = [];
      for (const method of ['log', 'warn', 'error'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        });
      }
      try {
        const before = await events();
        const response = await call('transcription/token', 'POST');
        const body = (await response.json()) as Json;
        expect(response.status).toBe(200);
        expect(body).toEqual({
          token: TOKEN,
          expiresAt: expect.any(String),
          listenUrl: expect.stringMatching(
            /\/v1\/listen\?model=nova-3&multichannel=true&diarize_model=latest&smart_format=true&detect_language=true$/,
          ),
        });
        expect(Date.parse(body.expiresAt)).toBeLessThanOrEqual(Date.now() + 600_000);
        expect(await events()).toBe(before + 1);
        const config = (await (await call('capture/config')).json()) as Json;
        expect(config.transcription).toBe(true);
        expect(lines.filter((line) => line.includes(KEY) || line.includes(TOKEN))).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('keeps neither the key nor the token in the audit log', async () => {
      const rows = await stack.adminSql`
        select detail from audit_events where action = 'transcription.token'`;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.detail).toEqual({ ttlSeconds: 600 });
    });

    it('answers an agent key 403 forbidden, and asks Deepgram nothing', async () => {
      const made = await rest(stack, a).post('agents', { name: 'a-transcribe', owner: 'a@test' });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      // Every scope, remember included: what refuses it is that it is not a person.
      const minted = await rest(stack, a).post(`agents/${made.body.id}/keys`, {
        scopes: ['read', 'write', 'remember'],
      });
      expect(minted.status).toBe(201); // minted at run time; never in a failure message
      const before = [await events(), asked];
      const response = await call('transcription/token', 'POST', minted.body.key);
      expect(response.status).toBe(403);
      expect(((await response.json()) as Json).error.code).toBe('forbidden');
      expect([await events(), asked]).toEqual(before);
    });

    it('answers 503 busy when Deepgram is down, and records nothing', async () => {
      up = false;
      try {
        const before = await events();
        const response = await call('transcription/token', 'POST');
        expect(response.status).toBe(503);
        expect(((await response.json()) as Json).error.code).toBe('busy');
        expect(await events()).toBe(before);
      } finally {
        up = true;
      }
    });
  });
});
