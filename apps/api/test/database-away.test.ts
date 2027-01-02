import { type AddressInfo, createServer } from 'node:net';
import { closeDb, createDb } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import { authed, testApp, testCtx, W } from './helpers.ts';

const AWAY = {
  code: 'busy',
  message: 'The database cannot be reached right now. Send the request again in a few seconds.',
  retryAfterSeconds: 3,
};

it('answers a refused connection with 503 busy and Retry-After, including /healthz', async () => {
  const logged: string[] = [];
  const errors = vi.spyOn(console, 'error').mockImplementation((line) => logged.push(String(line)));
  const warnings = vi.spyOn(console, 'log').mockImplementation((line) => logged.push(String(line)));
  // Close the server before asking postgres.js to connect, so this port refuses without a database.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const db = createDb(`postgres://probe@127.0.0.1:${port}/probe`);
  try {
    const ctx = testCtx(db);
    const app = createApp({
      ctx,
      authenticate: async (ctx) => {
        await ctx.db.execute(sql`select 1`);
        return testCaller();
      },
    });
    for (const path of [`${W}/tree`, '/healthz']) {
      const response = await app.request(path, { headers: authed });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('3');
      expect(await response.json()).toEqual({ error: AWAY });
    }
    expect(logged.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: 'error',
        message: 'The database was busy',
        code: 'ECONNREFUSED',
      }),
      expect.objectContaining({
        level: 'error',
        message: 'The database was busy',
        code: 'ECONNREFUSED',
      }),
    ]);
    expect(logged.join('\n')).not.toContain('postgres://');
  } finally {
    errors.mockRestore();
    warnings.mockRestore();
    await closeDb(db);
  }
});

it('passes the same safe-to-repeat failure through MCP tools', async () => {
  const error = Object.assign(new Error('Failed query: select secret_parameter'), {
    name: 'DrizzleQueryError',
    cause: { code: '57P03', message: 'the database system is starting up' },
  });
  const app = testApp(async () => {
    throw error;
  });
  // The MCP endpoint resolves the same caller through ctx first; a connect failure therefore
  // returns the 503 envelope before a tool server is made. tools.ts covers the tool result too.
  const response = await app.request('/mcp', {
    method: 'POST',
    headers: {
      ...authed,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read', arguments: { id: '22222222-2222-4222-8222-222222222222' } },
    }),
  });
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('3');
  expect(await response.json()).toEqual({ error: AWAY });
});
