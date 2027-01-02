// The API's stop with an agent's message line open, on the real route (DEV-35560, from the second
// agent's check of pull request #1075). The line is an answer that never ends: counted as a request
// in flight it held the stop for the whole of its wait, in which the API takes no new connection.
// Every running agent session holds one.
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { closeDb, createDb } from '@onebrain/db';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { drainer, staysOpen } from '../src/drain.ts';
import { type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

/** API_DRAIN_MS as it is unless set. */
const DRAIN_MS = 4_000;

describe("the API's stop with an agent's message line open", () => {
  let stack: Stack;
  let admin: Rest;
  let http: ReturnType<typeof serve> | undefined;
  let db: ReturnType<typeof createDb> | undefined;
  let url = '';
  let drain: (ms: number) => Promise<void>;

  beforeAll(async () => {
    stack = await startStack();
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    const on = await admin.patch('/v1/workspaces/kenso', { agentMessages: true });
    expect(on.body.agentMessages).toBe(true);
    // An API of its own on the stack's database, started and drained as index.ts does it.
    db = createDb(stack.appUrl, { max: 3 });
    const app = createApp({ ctx: { ...(stack.ctx as Ctx), db } });
    const port = await new Promise<number>((resolve) => {
      http = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) =>
        resolve(info.port),
      );
    });
    url = `http://127.0.0.1:${port}`;
    drain = drainer(http as Server, staysOpen);
  }, 300_000);
  afterAll(async () => {
    (http as Server | undefined)?.closeAllConnections();
    http?.close();
    if (db) await closeDb(db);
    await stack?.stop();
  });

  it('does not wait its whole time for a line that only stays open', async () => {
    // An agent of the admin's with a key of its own, as `onebrain connect` makes one.
    const agent = await admin.post('agents', { name: 'laptop', owner: 'admin@test' });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    const key = await admin.post(`agents/${agent.body.id}/keys`, {});
    expect(key.status).toBe(201);
    const token: string = key.body.key;
    const registered = await rest({ ...stack, url }, token).put('agent-sessions', {
      harness: 'claude-code',
      session: 'session-1',
      state: 'working',
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const abort = new AbortController();
    const response = await fetch(
      `${url}/v1/workspaces/kenso/agent-messages/line?session=${registered.body.address}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: abort.signal },
    );
    expect(response.status).toBe(200);
    let text = '';
    let over = false;
    const reading = (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          text += decoder.decode(chunk, { stream: true });
        }
      } catch {
        // Cut by the server, or closed below.
      }
      over = true;
    })();
    await vi.waitFor(() => expect(text).toMatch(/^: open\n\n/));

    // Nothing else is in flight: only the line is open.
    const began = performance.now();
    await drain(DRAIN_MS);
    const took = performance.now() - began;
    abort.abort();
    await reading;
    expect(over).toBe(true);
    // With the line counted as in flight: 4,000 ms, the whole of the wait.
    expect(took).toBeLessThan(DRAIN_MS / 2);
  }, 60_000);
});
