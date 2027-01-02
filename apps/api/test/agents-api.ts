import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { Caller } from '@onebrain/db';
import { DomainError } from '@onebrain/domain';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import type { AppDeps } from '../src/routes/shared.ts';
import { ID, testCtx } from './helpers.ts';

export type Http = { url: string; server: Server; stop: () => Promise<void> };

/**
 * An API over HTTP whose coding agents are at `url`, for whoever `who` says is asking: null is a key
 * that was revoked. It has no database, so a call that records something says so in its log.
 */
export async function serveApi(
  url: string,
  who: () => Partial<Caller> | null,
  {
    agentStreams,
    env = {},
    port: at = 0,
    servers = [],
  }: { agentStreams?: AppDeps['agentStreams']; env?: object; port?: number; servers?: Server[] },
): Promise<Http> {
  const ctx = testCtx();
  const set = {
    CODING_AGENTS_URL: url,
    CODING_AGENTS_KEY: ['stream', 'test', 'key'].join('-'),
    CODING_AGENTS_WORKSPACE: ID,
  };
  ctx.env = { ...ctx.env, ...set, ...env };
  const app = createApp({
    ctx,
    ...(agentStreams ? { agentStreams } : {}),
    authenticate: async (_ctx, _bearer, _slug, via) => {
      const is = who();
      if (!is) throw new DomainError('unauthorized', 'This key was revoked');
      return testCaller({
        email: 'ed@test',
        workspaceId: ID,
        scopes: ['agents:read'],
        via: via as 'cli',
        ...is,
      });
    },
  });
  let server: Server | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: at, hostname: '127.0.0.1' }, (info) =>
      resolve(info.port),
    ) as Server;
  });
  const running = server as Server;
  servers.push(running);
  return {
    url: `http://127.0.0.1:${port}`,
    server: running,
    stop: () =>
      new Promise((resolve) => {
        running.close(() => resolve());
        running.closeAllConnections();
      }),
  };
}
