import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Server as NetServer, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * A request whose answer stays open until its client leaves, as server-sent events: an agent's message
 * line (routes/agent-messages-line.ts), which every running agent session holds, and the stream of a
 * coding agent's thread (routes/coding-agents-stream.ts). Neither loses anything when it ends: its
 * client opens the next one.
 */
export function staysOpen(req: IncomingMessage): boolean {
  return /^\/v1\/workspaces\/[^/]+\/(agent-messages\/line|coding-agents\/[^/]+\/stream)(\?|$)/.test(
    req.url ?? '',
  );
}

/**
 * For the API's stop. Call it when the server starts: the function it returns stops `server`
 * taking connections and requests and waits for the requests in flight to be answered. It resolves
 * when no connection is left, or after `ms`. A stop with nothing slow in flight then takes as long
 * as its last answer.
 *
 * It cuts nothing that is still open after `ms`: the exit does. The pools' close, which comes next,
 * lets a statement that runs end, so a write whose statement ends then is stored. Its caller has to
 * hear that: cut here, it was told that the connection broke, and its next try met its own write.
 *
 * Node's own close() is wrong for this four times. It calls a connection idle as soon as its
 * answer is ended, with bytes of it still to write, so a large answer is cut short. A kept-alive
 * connection that was answering stays open for its keep-alive time, 5 seconds, after its answer.
 * Such a connection also goes on taking requests, so with callers that keep their connections (a
 * proxy does) the stop never runs out of answers to wait for. And an answer that `stays` open
 * holds it for the whole of `ms`. So this keeps the connections and the answers open on each from
 * the start. At the stop it closes the connections with no answer open and ends the answers that
 * stay open, and it closes each other connection when its last answer has gone out whole. It stops
 * listening with the close under http's.
 */
export function drainer(
  server: Server,
  stays: (req: IncomingMessage) => boolean = () => false,
): (ms: number) => Promise<void> {
  const open = new Map<Socket, Set<ServerResponse>>();
  let stopping = false;
  server.on('connection', (socket) => {
    open.set(socket, new Set());
    socket.once('close', () => open.delete(socket));
  });
  // Before the listener that answers, which can end an answer as it is called.
  server.prependListener('request', (req, res) => {
    const socket = req.socket;
    const answers = open.get(socket);
    if (!answers) return;
    answers.add(res);
    // One that comes in during the stop, behind an answer on its connection: the last one there.
    if (stopping) res.setHeader('Connection', 'close');
    // After the last byte went to the system, or when the connection broke.
    res.once('close', () => {
      answers.delete(res);
      if (stopping && answers.size === 0) socket.destroySoon();
    });
  });
  return (ms) =>
    new Promise((resolve) => {
      stopping = true;
      const limit = setTimeout(resolve, ms);
      NetServer.prototype.close.call(server, () => {
        clearTimeout(limit);
        resolve();
      });
      for (const [socket, answers] of open) {
        if (answers.size === 0) socket.destroy();
        for (const res of answers) {
          if (stays(res.req)) res.destroy();
          // Tells the caller not to send its next request here.
          else if (!res.headersSent) res.setHeader('Connection', 'close');
        }
      }
    });
}

/**
 * The API's stop, for index.ts: the requests in flight get `drainMs` to be answered (`drain`, from
 * `drainer`), then the queue stops and the pools close. That close waits for the statements that
 * run, so a write that ends during it is answered too. 'cut' when all of it was not over after
 * `stopMs`: the caller exits then, with whatever a step still waits for left open, so the stop
 * never runs into the kill Docker sends 10 seconds after the signal. A statement stuck in SQL
 * holds the pools' close for 5 seconds (closeDb), which after a full wait for the answers ended
 * 0.4 seconds before that kill.
 *
 * With `drainMs` 0 (API_DRAIN_MS=0) it is the stop from before DEV-35560, line for line: the
 * server's own close, not waited for, the queue, the pools, and no limit on them.
 */
export async function stopApi(parts: {
  server: { close(): unknown };
  drain: ((ms: number) => Promise<void>) | undefined;
  drainMs: number;
  stopMs: number;
  queue: { stop(): Promise<unknown> };
  closePools(): Promise<unknown>;
}): Promise<'stopped' | 'cut'> {
  const { drain } = parts;
  if (!drain || parts.drainMs <= 0) {
    parts.server.close();
    await parts.queue.stop();
    await parts.closePools();
    return 'stopped';
  }
  const steps = async () => {
    await drain(parts.drainMs);
    await parts.queue.stop();
    await parts.closePools();
    return 'stopped' as const;
  };
  const limit = new AbortController();
  const late = sleep(parts.stopMs, 'cut' as const, { signal: limit.signal }).catch(
    () => 'cut' as const,
  );
  try {
    return await Promise.race([steps(), late]);
  } finally {
    limit.abort();
  }
}
