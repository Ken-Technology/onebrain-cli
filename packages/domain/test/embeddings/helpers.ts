import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { loadEnv } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { basis, type Fixture } from '../chunks/fixture.ts';

// Built at run time from parts: never a secret-shaped literal in a file.
export const WORKSPACE_KEY = ['workspace', 'test', 'key'].join('-');
export const SERVER_KEY = ['server', 'test', 'key'].join('-');

type Body = { model: string; input: string[]; dimensions: number };
export type Seen = { path: string | undefined; authorization: string | undefined; body: Body };

/** An OpenAI-compatible endpoint on 127.0.0.1. It answers `data` in reverse order: a client must sort by index. */
export async function fakeEndpoint(
  vectorFor: (text: string) => number[] = (text) => basis(text.length % 1024),
) {
  const seen: Seen[] = [];
  // statusFor, when set, picks the status of each request from its input (null: `status`).
  const state = {
    dimensions: 1024,
    status: 200,
    delayMs: 0,
    statusFor: null as ((input: string[]) => number | null) | null,
    /** Closes the connection of this many next requests, with no answer. */
    hangUps: 0,
    /** Compresses the answer, as a provider does for a client that takes it so. */
    gzip: false,
  };
  let connections = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => {
      raw += part;
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as Body;
      seen.push({ path: req.url, authorization: req.headers.authorization, body });
      const data = body.input.map((text, index) => {
        const vector = vectorFor(text);
        return {
          index,
          embedding: Array.from({ length: state.dimensions }, (_, j) => vector[j] ?? 0),
        };
      });
      const status = state.statusFor?.(body.input) ?? state.status;
      if (state.hangUps > 0) {
        state.hangUps -= 1;
        req.socket.destroy();
        return;
      }
      const answer = JSON.stringify({ data: data.reverse() });
      const packed = state.gzip && /gzip/.test(`${req.headers['accept-encoding']}`);
      setTimeout(() => {
        res
          .writeHead(status, {
            'content-type': 'application/json',
            ...(packed && { 'content-encoding': 'gzip' }),
          })
          .end(packed ? gzipSync(answer) : answer);
      }, state.delayMs);
    });
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const reset = () => {
    seen.length = 0;
    Object.assign(state, { dimensions: 1024, status: 200, delayMs: 0, statusFor: null });
    Object.assign(state, { hangUps: 0, gzip: false });
  };
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    seen,
    state,
    connections: () => connections,
    reset,
    close,
  };
}
export type FakeEndpoint = Awaited<ReturnType<typeof fakeEndpoint>>;

/** Public endpoints the operator of these tests allows, besides the fake one. Nothing listens there. */
export const ALLOWED = ['https://203.0.113.10/v1', 'https://203.0.113.11/v1'];

/**
 * The env of these tests: fake local model, private addresses allowed, the fake endpoint as the
 * server's, and on the allowlist ALLOWED and the fake endpoint's /other path.
 */
export const testEnv = (endpoint: FakeEndpoint) =>
  loadEnv({
    EMBEDDINGS: 'fake',
    EMBEDDINGS_ALLOW_PRIVATE: 'true',
    EMBEDDINGS_REMOTE_URL: endpoint.url,
    EMBEDDINGS_REMOTE_KEY: SERVER_KEY,
    EMBEDDINGS_ALLOWED_ENDPOINTS: [...ALLOWED, `${endpoint.url}/other`].join(','),
  });

/** A workspace admin of kenso who is a person: the only caller the setting takes. */
export async function addAdmin(fx: Pick<Fixture, 'admin' | 'kenso' | 'asA'>): Promise<Caller> {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'admin@test', 'admin@test', ${fx.kenso}) returning id`);
  const id = (row as { id: string }).id;
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'admin')`,
  );
  return {
    ...fx.asA,
    principalId: id,
    actsAs: id,
    displayName: 'admin@test',
    email: 'admin@test',
    role: 'admin',
  };
}
