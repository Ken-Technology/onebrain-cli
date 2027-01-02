import { createRoute, z } from '@hono/zod-openapi';
import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import {
  authenticate,
  type Credentials,
  DomainError,
  type IncomingMessage,
  listenForMessages,
  MESSAGES_PAGE,
  pgErrorCode,
  requireMessages,
  seenForLine,
  seenSession,
  takeForLine,
} from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { TakeAgentMessagesQuery } from '../schemas/messages.ts';
import { type AppDeps, callerOf, errors, newRouter, security, ws } from './shared.ts';

/** How often a line says something: a proxy in front may close a connection silent for a minute or two. */
export const BEAT_MS = 25_000;
/** How often it says that its session is there: not seen for 11 minutes, a session has ended. */
export const SEEN_MS = 5 * 60_000;

/** `read` hands out what waits and was not written yet. */
type Line = { read: () => void; end: () => void };
/** The open lines of this process, each under the name NOTIFY has for its session. */
export type OpenLines = Map<string, Line>;

/**
 * The open line of a session (DEV-33602): what One Brain sends its agent, as server-sent events. A
 * handler that returned holds no slot of the gate, so a line takes none, and one database
 * connection listens for all of them, from the first line on.
 *
 * Nothing is lost when a line ends, whatever ended it: a message waits until the client says it has
 * it, and the client opens another line, which starts with what waits.
 */
export function agentMessagesLineRoutes(deps: AppDeps) {
  const { ctx, messageLines = {} } = deps;
  const { beatMs = BEAT_MS, seenMs = SEEN_MS, open = new Map() as OpenLines } = messageLines;
  const resolve = deps.authenticate ?? authenticate;
  const router = newRouter();

  let listening: Promise<void> | undefined;
  const listen = () => {
    listening ??= listenForMessages(
      ctx,
      (name) => open.get(name)?.read(),
      () => {
        for (const line of open.values()) line.read();
      },
    ).catch((error: unknown) => {
      listening = undefined; // the next line tries again
      throw error;
    });
    return listening;
  };

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-messages/line'),
      operationId: 'openAgentMessageLine',
      description:
        "An open line (server-sent events) for a session of the caller. First the messages that wait for it and its sub-agents, oldest first, then each new one as it comes: `event: message`, `id` and, as `data`, what GET agent-messages/waiting answers for one. A comment every 25 seconds keeps it open. A second line for the session closes the first, and a line ends when its key no longer opens the workspace: open another one. 404 while the workspace's agentMessages is off.",
      security,
      request: { params: WorkspaceParams, query: TakeAgentMessagesQuery },
      responses: {
        200: {
          description: 'The line. It stays open',
          content: { 'text/event-stream': { schema: z.string() } },
        },
        ...errors,
      },
    }),
    async (c) => {
      const caller = callerOf(c);
      const { session } = c.req.valid('query');
      const bearer = c.req.header('authorization')?.split(/\s+/)[1] as string; // authMiddleware read it
      const { workspaceSlug, via } = caller;
      const name = await seenSession(ctx, caller, session);
      const headers = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' };
      // Nobody reads the body of a HEAD, so nobody would end its line, and it would close the real one.
      if (c.req.method === 'HEAD') return new Response(null, { headers });
      await listen();
      const credentials = { bearer, workspaceSlug, via };
      return new Response(openLine(name, session, credentials, caller.pathPrefix !== null), {
        headers,
      });
    },
  );

  /** `folderKey`: the key that opened it is for one folder. No key becomes one, or stops being one. */
  function openLine(
    name: string,
    session: string,
    credentials: Credentials,
    folderKey: boolean,
  ): ReadableStream {
    const signIn = async (): Promise<Caller> => {
      const { bearer, workspaceSlug, via } = credentials;
      const who = await resolve(ctx, bearer, workspaceSlug, via);
      if (!('workspaceId' in who)) throw new DomainError('not_found', 'No such workspace');
      return who;
    };
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    // Resolves once the client took it, so a slow client holds one message here and not all.
    const write = (text: string) => writer.write(encoder.encode(text));
    const written = new Set<string>();
    let over = false;
    let reading = false;
    let again = false;

    const end = () => {
      if (over) return;
      over = true;
      clearInterval(beat);
      clearInterval(seen);
      if (open.get(name) === line) open.delete(name);
      writer.close().catch(() => {}); // the client left before
    };
    /** A refusal is how a line ends when its key is revoked or the setting goes off: no log line. */
    const fail = (error: unknown) => {
      if (!over && !(error instanceof DomainError)) {
        log.warn('A message line ended', {
          name: (error as Error)?.name,
          code: pgErrorCode(error),
        });
      }
      end();
    };
    // What waits and was not written, page after page, and never on from the last one written: a
    // message is as old as its transaction, so one that is there only now can be older.
    const handOut = async () => {
      let page: IncomingMessage[];
      do {
        page = await takeForLine(ctx, credentials, session, written);
        for (const [i, message] of page.entries()) {
          // The key and the setting are checked before each message: for the first one just now.
          if (i > 0) await requireMessages(ctx, await signIn());
          if (over) return;
          written.add(message.id);
          await write(`event: message\nid: ${message.id}\ndata: ${JSON.stringify(message)}\n\n`);
        }
      } while (page.length === MESSAGES_PAGE && !over);
    };
    // One read at a time. A message that comes during one gets another read right after it.
    const read = async () => {
      again = true;
      if (reading) return;
      reading = true;
      try {
        while (again && !over) {
          again = false;
          await handOut();
        }
      } catch (error) {
        fail(error);
      } finally {
        reading = false;
      }
    };
    const beat = setInterval(() => void write(': beat\n\n').catch(end), beatMs);
    // It has what waits read too: a listening connection can go silent without closing. Never as part of
    // a read, which a slow client holds up: the session would count as ended.
    const seen = setInterval(
      () =>
        void seenForLine(ctx, credentials, session, written, folderKey)
          .then((waits) => waits && line.read())
          .catch(fail),
      seenMs,
    );

    const line: Line = { read: () => void read(), end };
    open.get(name)?.end();
    open.set(name, line);
    writer.closed.catch(end); // the client left
    write(': open\n\n').catch(end);
    line.read();
    return readable;
  }

  return router;
}
