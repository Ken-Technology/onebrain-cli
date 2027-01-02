import type { ServerResponse } from 'node:http';
import type { HttpBindings } from '@hono/node-server';
import { createRoute, z } from '@hono/zod-openapi';
import { log } from '@onebrain/core';
import {
  AGENT_CHAT_ID,
  type AgentNews,
  authenticate,
  DomainError,
  followAgents,
  pgErrorCode,
  requireAgentOperation,
  surfaceOf,
} from '@onebrain/domain';
import { booleanQuery, WorkspaceParams } from '../schemas/common.ts';
import { BEAT_MS } from './agent-messages-line.ts';
import { AGENT_CHAT_HEADER } from './coding-agents.ts';
import { type AppDeps, callerOf, errors, newRouter, security, ws } from './shared.ts';

/** How often an open stream looks again who asks: a revoked key ends it within a minute. */
export const CHECK_MS = 25_000;

const Params = WorkspaceParams.extend({
  id: z.string().min(1).openapi({ description: 'The chat, by its id', example: '261230-k3f9qa' }),
});
const Query = z.object({
  cursor: z.string().min(1).optional().openapi({
    description: 'Where to go on from: `cursor` of an answer, or the `id` of an event here',
  }),
  types: z.string().min(1).optional().openapi({
    description: 'Only these types, with commas between, like text,tool.end',
  }),
  descendants: booleanQuery('descendants'),
});
const Headers = z.object({
  'last-event-id': z.string().optional().openapi({
    description: 'The `id` of the last event a reader got, as a browser sends it. Before `cursor`',
  }),
  [AGENT_CHAT_HEADER]: z.string().regex(AGENT_CHAT_ID).optional().openapi({
    description: 'The chat this call comes from, by its id, when an agent in one makes it',
  }),
});

// Cloudflare and its tunnel pass such an answer on as it comes, and a server in between that would
// pack it or keep it back is told not to: `no-transform`, and nginx by its own header.
const HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
};

/** What is written of one piece of news. JSON has no line end of its own in it. */
const textOf = ({ event, id, data }: AgentNews): string =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * The thread of a coding agent as it happens (AMEM-165), as server-sent events. followAgents says what
 * comes. Here is what keeps it open and what ends it: its reader leaves, the server stops (staysOpen
 * in drain.ts), or whoever opened it may not read there any more.
 *
 * A handler that returned holds no slot of the gate, so an open stream takes none.
 */
export function codingAgentsStreamRoutes(deps: AppDeps) {
  const { ctx, agentStreams = {} } = deps;
  const { beatMs = BEAT_MS, checkMs = CHECK_MS, waits } = agentStreams;
  const resolve = deps.authenticate ?? authenticate;
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/coding-agents/{id}/stream'),
      operationId: 'codingAgentsStream',
      description:
        "What happens in a chat of the coding agents, as server-sent events that go on until the reader leaves. `event` is an event's type, `data` the event as codingAgentsEvents gives it, and `id` the cursor after it: a reader that comes back with it as Last-Event-ID, or as `cursor`, gets everything after it once. Without either, the first event is a `snapshot`, the answer of codingAgentsRead. Three more events are the stream's own. `stale_cursor`: the cursor is no good, and the stream ends; open it without one. `missing`: the chats under this one whose server does not answer, and an empty list once all do. `unavailable`: the coding agents do not answer, and the stream goes on once they do. A comment every 25 seconds keeps it open. It ends within a minute after its key is revoked or loses the scope. Needs the agents:read scope. 404 in a workspace without coding agents.",
      security,
      middleware: async (c, next) => {
        requireAgentOperation(ctx, callerOf(c), 'events');
        await next();
      },
      request: { params: Params, query: Query, headers: Headers },
      responses: {
        200: {
          description: 'The stream. It stays open',
          content: { 'text/event-stream': { schema: z.string() } },
        },
        ...errors,
      },
    }),
    async (c) => {
      let caller = callerOf(c);
      const { workspaceSlug, via } = caller;
      const bearer = c.req.header('authorization')?.split(/\s+/)[1] as string; // authMiddleware read it
      const { cursor: given, types, descendants } = c.req.valid('query');
      const cursor = c.req.header('last-event-id') || given;
      const ending = new AbortController();
      const news = followAgents(
        ctx,
        () => caller,
        {
          id: c.req.valid('param').id,
          ...(cursor ? { cursor } : {}),
          ...(types ? { types } : {}),
          ...(descendants ? { descendants } : {}),
        },
        {
          surface: surfaceOf(caller),
          chat: c.req.header(AGENT_CHAT_HEADER) ?? null,
          away: c.get('away'),
          left: AbortSignal.any([c.req.raw.signal, ending.signal]),
          ...(waits ? { waits } : {}),
        },
      );
      // Before anything is open: what refuses it is this answer's status.
      const first = await news.next();
      if (c.req.method === 'HEAD') {
        await news.return(); // nobody reads a body, so nobody would end it
        return new Response(null, { headers: HEADERS });
      }
      const look = async () => {
        const who = await resolve(ctx, bearer, workspaceSlug, via);
        if (!('workspaceId' in who)) throw new DomainError('not_found', 'No such workspace');
        requireAgentOperation(ctx, who, 'events');
        caller = who;
      };
      const { outgoing } = (c.env ?? {}) as Partial<HttpBindings>;
      const body = openStream(news, first, look, ending, outgoing as ServerResponse);
      return new Response(body, { headers: HEADERS });
    },
  );

  function openStream(
    news: AsyncGenerator<AgentNews[], void>,
    first: IteratorResult<AgentNews[], void>,
    look: () => Promise<void>,
    ending: AbortController,
    outgoing: ServerResponse | undefined,
  ): ReadableStream {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    let writing = false;
    // Resolves once the reader took it: until then nothing more is asked for (followAgents).
    const write = async (text: string) => {
      writing = true;
      await writer.write(encoder.encode(text));
      writing = false;
    };
    const end = () => {
      if (ending.signal.aborted) return;
      ending.abort();
      clearInterval(beat);
      clearInterval(looking);
      // A reader that takes nothing would keep the connection, with what it was still to get.
      if (writing) outgoing?.destroy();
      writer.close().catch(() => {}); // the reader left before
    };
    /** A refusal is how a stream ends when its key is revoked: no log line. */
    const fail = (error: unknown) => {
      if (!ending.signal.aborted && !(error instanceof DomainError)) {
        log.warn('A stream of a coding agent ended', {
          name: (error as Error)?.name,
          code: pgErrorCode(error),
        });
      }
      end();
    };
    const run = async () => {
      await write(': open\n\n');
      for (let page = first; !page.done; page = await news.next()) {
        for (const one of page.value) await write(textOf(one));
      }
    };
    // Not behind what a slow reader has not taken yet: that keeps the connection busy by itself.
    const beat = setInterval(() => {
      if (!writing) write(': beat\n\n').catch(end);
    }, beatMs);
    const looking = setInterval(() => void look().catch(fail), checkMs);
    writer.closed.catch(end); // the reader left
    run().then(end, fail);
    return readable;
  }

  return router;
}
