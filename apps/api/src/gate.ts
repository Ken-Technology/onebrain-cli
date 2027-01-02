import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { HttpBindings } from '@hono/node-server';
import { log } from '@onebrain/core';
import { DomainError } from '@onebrain/domain';
import type { Context, MiddlewareHandler } from 'hono';
import { addressKey, clientAddress } from './rate-limit.ts';
import { type AppEnv, fail } from './routes/shared.ts';

/** How long a request waits for a slot before it answers 503 busy (DEV-17150). */
export const GATE_WAIT_MS = 5_000;
/**
 * How long after its arrival a request that does the work of several may still take a slot for the
 * next piece (NextSlot). `onebrain mcp` gives a tool call 55 seconds.
 */
export const BATCH_DEADLINE_MS = 30_000;
/**
 * How many POST agent-files run at once. Each takes a lock on its file and writes to every agent
 * that is new to it, so many agents on one file could hold every database connection. The
 * others wait in a line of their own, without a slot of the gate, and `onebrain mcp` sends again.
 */
export const AGENT_FILES_IN_FLIGHT = 2;
/** The Retry-After of that 503, in seconds. */
export const GATE_RETRY_SECONDS = 2;
/** A wait this long is logged, as client.ts logs a wait for a database connection. */
const WAIT_LOG_MS = 1_000;

/** Ends a request's hold on its slot. Calling it again does nothing. */
export type Release = () => void;
export type Gate = {
  /**
   * A slot, or why there is none: 'busy' after the gate's wait, 'gone' once `signal` aborted (the
   * client left). A request waits in line, first come first served.
   */
  acquire: (signal: AbortSignal, wait?: number) => Promise<Release | 'busy' | 'gone'>;
  stats: () => { inFlight: number; waiting: number; limit: number };
};

/**
 * For a request that does the work of several (mcp/batch.ts), between two pieces of it: gives back
 * `held`, or else the slot the request came in with, and waits in line for another, so a batch
 * never keeps single requests out (DEV-32859). Throws busy when none came by the request's
 * BATCH_DEADLINE_MS. Whoever takes a slot gives it back.
 */
export type NextSlot = (held?: Release) => Promise<Release>;

/**
 * Runs `work` without the request's slot, for one that waits for another server and does no database
 * work meanwhile (routes/coding-agents.ts): 16 calls that wait up to 48 seconds would else keep every
 * request out. It is back in line after, for AWAY_BACK_MS at most, and goes on without a slot when none
 * came: what the other server did is done, and the caller has to hear of it.
 */
export type Away = <T>(work: () => Promise<T>) => Promise<T>;
/** Short, as the caller's own time runs: `onebrain mcp` gives a tool call 55 seconds for all of it. */
export const AWAY_BACK_MS = 1_000;

/**
 * At most `limit` holders at once; the rest wait in line up to `waitMs`. A freed slot goes
 * straight to the longest waiter, so a newcomer never takes it from one in line.
 */
export function createGate(limit: number, waitMs = GATE_WAIT_MS): Gate {
  let inFlight = 0;
  // Each waiter's wake-up, in the order they came: a Set keeps insertion order.
  const line = new Set<() => void>();

  const free = () => {
    const next = line.values().next();
    if (next.done) {
      inFlight -= 1;
      return;
    }
    line.delete(next.value);
    next.value(); // the slot passes on: inFlight stays
  };
  const slot = (): Release => {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      free();
    };
  };

  return {
    stats: () => ({ inFlight, waiting: line.size, limit }),
    acquire: (signal, wait = waitMs) => {
      if (signal.aborted) return Promise.resolve('gone');
      if (inFlight < limit && line.size === 0) {
        inFlight += 1;
        return Promise.resolve(slot());
      }
      return new Promise((resolve) => {
        const leave = (outcome: 'busy' | 'gone') => {
          line.delete(wake);
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        };
        const onAbort = () => leave('gone');
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(slot());
        };
        const timer = setTimeout(() => leave('busy'), wait);
        signal.addEventListener('abort', onAbort, { once: true });
        line.add(wake);
      });
    },
  };
}

/**
 * A body of at most this many bytes counts against no budget (DEV-17724): a small request is never
 * refused for want of room. It has FIRST_BYTES_MS to arrive instead. A larger one counts in full.
 */
export const UNCOUNTED_BODY_BYTES = 1024 * 1024;
/**
 * How long a body may take to arrive while it counts for nothing: all of a small one, the first
 * UNCOUNTED_BODY_BYTES of a chunked one. About 280 kbit/s.
 */
export const FIRST_BYTES_MS = 30_000;
/** What one client holds of the budget at most (DEV-17724), so one address cannot fill it. */
export const BODY_BYTES_PER_CLIENT = 64 * 1024 * 1024;
/**
 * An IPv6 client of the budget is its /56, often one home line's block, so its 256 /64s share one
 * BODY_BYTES_PER_CLIENT. The rate limits count by /64 (rate-limit.ts addressKey).
 */
const BODY_CLIENT_IPV6_PREFIX = 56;

/** A body's bytes in the budget (createBodyBudget). */
export type BodyHold = {
  /** Counts `bytes` more of this body: false, counting nothing, when they would not fit. */
  add: (bytes: number) => boolean;
  /** Gives back every byte this body counted. Calling it again does nothing. */
  release: () => void;
};
export type BodyBudget = {
  /**
   * A hold for a new body from `client`, or 'full' when `expected` bytes would not fit beside
   * those held, by everyone or by that client.
   */
  open: (client: string, expected: number) => BodyHold | 'full';
  /** The bytes `client` holds. */
  heldBy: (client: string) => number;
  stats: () => {
    heldBytes: number;
    reading: number;
    limitBytes: number;
    clientLimitBytes: number;
  };
};

/**
 * The bytes of request bodies still arriving, for the whole process: never more than `limitBytes`,
 * and never more than `clientLimitBytes` from one client (DEV-17724). A body counts the bytes that
 * arrived, not the length it declared, so headers alone take no room.
 */
export function createBodyBudget(limitBytes: number, clientLimitBytes: number): BodyBudget {
  let heldBytes = 0;
  let reading = 0;
  // Each client with a body open: what its bodies hold, and how many there are.
  const clients = new Map<string, { held: number; reading: number }>();
  return {
    stats: () => ({ heldBytes, reading, limitBytes, clientLimitBytes }),
    heldBy: (client) => clients.get(client)?.held ?? 0,
    open: (client, expected) => {
      const theirs = clients.get(client) ?? { held: 0, reading: 0 };
      if (heldBytes + expected > limitBytes || theirs.held + expected > clientLimitBytes) {
        return 'full';
      }
      clients.set(client, theirs);
      theirs.reading += 1;
      reading += 1;
      let mine = 0;
      let open = true;
      return {
        add: (bytes) => {
          if (!open || heldBytes + bytes > limitBytes) return false;
          if (theirs.held + bytes > clientLimitBytes) return false;
          heldBytes += bytes;
          theirs.held += bytes;
          mine += bytes;
          return true;
        },
        release: () => {
          if (!open) return;
          open = false;
          heldBytes -= mine;
          theirs.held -= mine;
          reading -= 1;
          theirs.reading -= 1;
          if (theirs.reading === 0) clients.delete(client);
        },
      };
    },
  };
}

export type ReadBodyOptions = {
  /** The largest body: over it, `tooLarge` answers. */
  maxBytes: number;
  budget: BodyBudget;
  tooLarge: (c: Context<AppEnv>) => Response;
  /** FIRST_BYTES_MS, or less in a test. */
  firstBytesMs: number;
};

/**
 * Reads a request's whole body into memory, at most `maxBytes` (else `tooLarge` answers), before
 * its request takes a slot (DEV-17150): app.ts mounts it on /v1/* and /mcp before the gate and
 * before sign-in. A slow upload then holds its socket and its bytes, never a slot. What runs after
 * it (a route's validator, the MCP transport) reads the copy in memory.
 *
 * Until it is handed on, a body larger than UNCOUNTED_BODY_BYTES counts every byte that arrived
 * against `budget` (DEV-17724), from its first, for the client it came from (an IPv4 address, an
 * IPv6 /56): uploads nobody has signed in yet hold at most its limit, and one client at most its
 * share. A body whose length would not fit answers 503 busy before a byte of it is read, and one
 * that outgrows the room left answers it then. A chunked body counts once it is past
 * UNCOUNTED_BODY_BYTES, the bytes before included. A small body is never refused: it counts for
 * nothing, and answers 408 instead when it took over `firstBytesMs` to arrive, as does a chunked
 * one whose first MB did. Each such answer logs one line, with numbers only, and closes the
 * connection, as does a 413: the rest of the body is read and dropped, never kept, for 2 seconds
 * at most (closeAfter), and a request the client pipelined behind it runs nothing and gets no
 * answer. A client that leaves before its body arrived gets 499, as at the gate, and nothing
 * runs; a body Node's request timeout cut off logs the same line as a late one, and a client that
 * left on its own logs nothing. Every path gives the bytes back.
 */
export function readBodyFirst({
  maxBytes,
  budget,
  tooLarge,
  firstBytesMs,
}: ReadBodyOptions): MiddlewareHandler<AppEnv> {
  const noRoom = (c: Context<AppEnv>, client: string) => {
    log.warn('No room for a request body', {
      ...budget.stats(),
      clientHeldBytes: budget.heldBy(client),
    });
    c.set('turnedAway', 'busy'); // its one line: no slow-request line too
    return new DomainError(
      'busy',
      `The server is busy with other uploads. Send the request again in ${GATE_RETRY_SECONDS} seconds.`,
      { retryAfterSeconds: GATE_RETRY_SECONDS },
    );
  };
  return async (c, next) => {
    const raw = c.req.raw;
    // A request a client pipelined behind one answered before its body arrived: that answer said
    // close, so nothing more runs on its connection (RFC 9112 section 9.6). No line: it counts as a
    // client gone. Its 499 is never sent: Node writes a connection's answers in order, and once the
    // one that says close is out it closes the connection, so it never hands this one the socket.
    // The connection stays as it is, so the answers to requests sent before the refused one still
    // go out first. Node's parser lets the reader below take each chunk of a body before it parses
    // the next request, so a body refused in its last chunk has marked its connection by then.
    const incoming = (c.env as Partial<HttpBindings> | undefined)?.incoming;
    if (incoming && closing.has(incoming.socket)) {
      c.set('turnedAway', 'gone');
      return new Response(null, { status: 499 });
    }
    // Asked first, and `raw.body` only then: the server makes a whole Request to answer that.
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
    // Over HTTP/1.1 a body comes with its length or in chunks; with neither, it is empty.
    const chunked = raw.headers.has('transfer-encoding');
    const length = chunked ? null : raw.headers.get('content-length');
    const declared = length === null ? undefined : Number.parseInt(length, 10);
    const isSmall = !chunked && (declared ?? 0) <= Math.min(maxBytes, UNCOUNTED_BODY_BYTES);
    if (incoming && isSmall) {
      const hold = budget.open(addressKey(clientAddress(c), BODY_CLIENT_IPV6_PREFIX), 0);
      const arrived = await smallBody(c, incoming, firstBytesMs);
      if (hold !== 'full') hold.release(); // it never is, for no bytes
      return arrived ?? next();
    }
    if (!raw.body) return next();
    if (declared !== undefined && declared > maxBytes) {
      closeAfter(c, raw.body);
      return tooLarge(c);
    }
    const client = addressKey(clientAddress(c), BODY_CLIENT_IPV6_PREFIX);
    // Whether it counts: a small body never does, a chunked one once it is past the line.
    let counts = declared !== undefined && declared > UNCOUNTED_BODY_BYTES;
    const hold = budget.open(client, counts ? (declared ?? 0) : 0);
    if (hold === 'full') {
      closeAfter(c, raw.body);
      throw noRoom(c, client);
    }

    const started = performance.now();
    const reader = raw.body.getReader();
    const body = arrivingBody();
    let counted = 0;
    // Why it was turned away: for want of room, the 503 noRoom made.
    let refused: 'too_large' | DomainError | 'late' | undefined;
    // A body that counts for nothing has firstBytesMs to arrive. Then one timer lets go of the
    // body, which ends the read in progress and leaves the body as it is: closeAfter drops the rest.
    let late = false;
    let timer = counts
      ? undefined
      : setTimeout(() => {
          late = true;
          reader.releaseLock();
        }, firstBytesMs);
    try {
      for (;;) {
        const got = await reader.read();
        if (got.done) break;
        const size = body.size + got.value.byteLength;
        if (size > maxBytes) {
          refused = 'too_large';
          break;
        }
        counts ||= size > UNCOUNTED_BODY_BYTES;
        if (counts) {
          clearTimeout(timer);
          timer = undefined;
          if (!hold.add(size - counted)) {
            // Its line now, while its own bytes still count, so it shows why.
            refused = noRoom(c, client);
            break;
          }
          counted = size;
        }
        body.add(got.value);
      }
    } catch (error) {
      if (late) {
        refused = 'late';
      } else if (raw.signal.aborted) {
        // Node cut it off at its request timeout (app.ts SERVER_OPTIONS) and answered 408 itself:
        // one line. A client that left on its own leaves none.
        if (cutByRequestTimeout(c)) tooSlow(body.size, started);
        c.set('turnedAway', 'gone'); // no fault: no slow-request line either
        return new Response(null, { status: 499 });
      } else {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      hold.release();
      reader.releaseLock();
    }
    // Each answer below comes before the whole body arrived.
    if (refused) closeAfter(c, raw.body);
    if (refused === 'too_large') return tooLarge(c);
    if (refused instanceof DomainError) throw refused;
    if (refused === 'late') return tooLate(c, body.size, started);
    c.req.raw = new Request(raw, { body: body.joined() });
    await next();
  };
}

/**
 * Reads a small body with its length, as nearly every request has one, or answers for one that did not
 * arrive. It counts for nothing, and Node's parser hands on no more bytes than it declared. It takes what
 * Node has, where the other way makes a web stream and two Requests for it, most of what reading a
 * body cost. `c.req` answers from the bytes kept here, and so does `c.req.raw`: what asks that one
 * (zod-openapi, for a body that names no type) must find the body that was sent, never an empty one.
 */
async function smallBody(
  c: Context<AppEnv>,
  incoming: IncomingMessage,
  firstBytesMs: number,
): Promise<Response | undefined> {
  const started = performance.now();
  const body = arrivingBody();
  const how = await new Promise<'whole' | 'late' | 'gone'>((resolve) => {
    const done = (outcome: 'whole' | 'late' | 'gone') => {
      clearTimeout(timer);
      incoming.off('data', body.add).off('end', whole).off('error', gone).off('close', gone);
      resolve(outcome);
    };
    const whole = () => done('whole');
    const gone = () => done('gone');
    const timer = setTimeout(() => {
      incoming.pause(); // what is still to come waits for closeAfter
      done('late');
    }, firstBytesMs);
    if (incoming.destroyed) gone();
    else incoming.on('data', body.add).on('end', whole).on('error', gone).on('close', gone);
  });
  if (how === 'gone') {
    if (cutByRequestTimeout(c)) tooSlow(body.size, started);
    c.set('turnedAway', 'gone'); // no fault: no slow-request line either
    return new Response(null, { status: 499 });
  }
  if (how === 'late') {
    if (c.req.raw.body) closeAfter(c, c.req.raw.body);
    return tooLate(c, body.size, started);
  }
  const bytes = body.joined();
  // Where the server looks for a body that somebody read from Node already (its `rawBody`): the raw
  // request reads these bytes, and makes a Request of them only for who asks it for one.
  (incoming as { rawBody?: Buffer }).rawBody = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  );
  // Hono keeps what it read of a body here, as promises whatever their type says.
  const read = c.req.bodyCache as { arrayBuffer?: Promise<ArrayBuffer>; text?: Promise<string> };
  read.arrayBuffer = Promise.resolve(bytes.buffer);
  if (/^application\/json\b/i.test(c.req.header('content-type') ?? '')) {
    read.text = Promise.resolve(new TextDecoder().decode(bytes));
  }
  return undefined;
}

/** The answer to a body that took too long to arrive, and its one line. */
function tooLate(c: Context<AppEnv>, receivedBytes: number, started: number): Response {
  tooSlow(receivedBytes, started);
  c.set('turnedAway', 'late'); // its one line: no slow-request line too
  return c.json(fail('request_timeout', 'The request body arrived too slowly'), 408);
}

/** How long a connection answered before its body arrived reads the rest, then closes. */
export const DISCARD_MS = 2_000;
/** How much of the rest it reads at most: twice the largest body (app.ts MAX_BODY_BYTES). */
export const DISCARD_BYTES = 32 * 1024 * 1024;
/** The connections closeAfter closes: a request pipelined behind on one runs nothing. */
const closing = new WeakSet<Socket>();

/**
 * Closes the connection after this answer, given before the body arrived whole (DEV-17724), so it
 * carries no other request: a proxy in front of the server would send another user's request on
 * it once it has sent the body, and that request would be cut off with a 502.
 *
 * It closes gently. Node closes a connection as soon as such an answer is written, and a client
 * still sending its body then gets a reset, which often loses it the answer it has not read yet: a
 * 503 it would send again turns into a network error. So the connection only ends its own side
 * once the answer is written, and the rest of `body` is read and dropped, none of it held, for at
 * most DISCARD_MS and DISCARD_BYTES. The connection closes when the body ended, the client left,
 * or one of those ran out. On a busy event loop DISCARD_MS runs late (500 refused uploads at once
 * that never stopped sending, at loopback speed, closed up to 3.9 s after their answer), but what
 * the reading costs is bounded by the bytes the client sends. Meanwhile Node still parses what
 * follows the body: a request a client pipelined behind it runs nothing (`closing`, readBodyFirst).
 */
function closeAfter(c: Context<AppEnv>, body: ReadableStream<Uint8Array>): void {
  c.header('Connection', 'close');
  const socket = (c.env as Partial<HttpBindings> | undefined)?.incoming?.socket;
  if (!socket || socket.destroyed) return; // app.request in a test: no connection
  closing.add(socket);
  const reader = body.getReader();
  // Node closes the connection with destroySoon once the answer is written: while the rest is
  // dropped, that only ends the API's side, after the answer.
  const close = socket.destroySoon;
  let answered = false;
  let dropping = true;
  socket.destroySoon = () => {
    answered = true;
    if (!dropping) close.call(socket);
    else if (socket.writable) socket.end();
  };
  const stop = () => {
    if (!dropping) return;
    dropping = false;
    clearTimeout(timer);
    if (answered) close.call(socket);
  };
  const timer = setTimeout(stop, DISCARD_MS);
  void (async () => {
    try {
      for (let dropped = 0; dropping && dropped < DISCARD_BYTES; ) {
        const got = await reader.read();
        if (got.done) break;
        dropped += got.value.byteLength;
      }
    } catch {
      // The client left, or the connection closed: nothing left to drop.
    } finally {
      stop();
    }
  })();
}

/** A body cut off for its time: what had arrived, and how long it had been arriving. */
function tooSlow(receivedBytes: number, started: number): void {
  log.warn('A request body arrived too slowly', {
    receivedBytes,
    ms: Math.round(performance.now() - started),
  });
}

/**
 * Whether Node's request timeout ended this request: it answers 408 and closes the socket with
 * ERR_HTTP_REQUEST_TIMEOUT. A client that leaves closes it with no error, or a reset.
 */
function cutByRequestTimeout(c: Context<AppEnv>): boolean {
  const bindings = c.env as Partial<HttpBindings> | undefined;
  const error = bindings?.incoming?.socket?.errored as NodeJS.ErrnoException | null | undefined;
  return error?.code === 'ERR_HTTP_REQUEST_TIMEOUT';
}

/** A block of a body as it arrives holds at most this: a small body's blocks are smaller. */
const BODY_BLOCK_BYTES = 64 * 1024;

/**
 * A body's bytes as they arrive, copied into blocks (DEV-17724): what it holds stays close to its
 * size, as the budget counts it, however small its chunks. A chunk kept as it came would cost an
 * object of its own, hundreds of bytes for a chunk of one. The blocks double from the first chunk's
 * size up to BODY_BLOCK_BYTES, so a small body holds about its size too.
 */
function arrivingBody() {
  const blocks: Uint8Array<ArrayBuffer>[] = [];
  let last = new Uint8Array(0);
  let filled = 0;
  let size = 0;
  return {
    get size() {
      return size;
    },
    add: (chunk: Uint8Array) => {
      for (let from = 0; from < chunk.byteLength; ) {
        if (filled === last.byteLength) {
          last = new Uint8Array(
            Math.min(BODY_BLOCK_BYTES, Math.max(size, chunk.byteLength - from)),
          );
          blocks.push(last);
          filled = 0;
        }
        const bytes = Math.min(last.byteLength - filled, chunk.byteLength - from);
        last.set(bytes === chunk.byteLength ? chunk : chunk.subarray(from, from + bytes), filled);
        filled += bytes;
        from += bytes;
        size += bytes;
      }
    },
    /** The whole body in one buffer. */
    joined: (): Uint8Array<ArrayBuffer> => {
      if (blocks.length === 1 && filled === last.byteLength) return last;
      const whole = new Uint8Array(size);
      let offset = 0;
      for (const block of blocks) {
        const part = block === last ? block.subarray(0, filled) : block;
        whole.set(part, offset);
        offset += part.byteLength;
      }
      return whole;
    },
  };
}

/**
 * The gate in front of the API's database work (app.ts mounts it on /v1/* and /mcp). A request
 * holds a slot until its handler returns its response, so a streamed body (an export) frees it at
 * its headers. One that waited GATE_WAIT_MS answers 503 busy with Retry-After, and one whose
 * client left (c.req.raw.signal) answers 499; neither runs anything, sign-in included. A wait of
 * a second or more leaves one line with numbers only, and a request turned away leaves no other.
 * A handler that does the work of several requests finds its NextSlot in `nextSlot`, and one that
 * waits for another server its Away in `away`.
 */
export function gateMiddleware(gate: Gate): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const signal = c.req.raw.signal;
    const deadline = performance.now() + BATCH_DEADLINE_MS;
    const inLine = async (wait?: number) => {
      const asked = performance.now();
      const slot = await gate.acquire(signal, wait);
      const waitMs = Math.round(performance.now() - asked);
      if (waitMs >= WAIT_LOG_MS) {
        log.warn('Waited for a request slot', {
          waitMs,
          outcome: typeof slot === 'function' ? 'slot' : slot,
          ...gate.stats(),
        });
      }
      return slot;
    };
    const busy = () =>
      new DomainError(
        'busy',
        `The server is busy with other requests. Send the request again in ${GATE_RETRY_SECONDS} seconds.`,
        { retryAfterSeconds: GATE_RETRY_SECONDS },
      );
    const slot = await inLine();
    // A request turned away leaves the line above only: app.ts's slow-request line skips it.
    if (slot === 'busy') {
      c.set('turnedAway', 'busy');
      throw busy();
    }
    // Nobody reads this answer, and it is no fault: 499, as app.ts answers a request whose
    // client closed it.
    if (slot === 'gone' || signal.aborted) {
      if (typeof slot === 'function') slot();
      c.set('turnedAway', 'gone');
      return new Response(null, { status: 499 });
    }
    let own = slot;
    c.set('nextSlot', async (held = own) => {
      held();
      const left = deadline - performance.now();
      const another = left > 0 ? await inLine(left) : 'busy';
      if (typeof another === 'function') return another;
      throw busy(); // or its client left, and nobody reads this
    });
    let away = 0;
    let left = 0;
    c.set('away', async (work) => {
      own();
      if (away++ === 0) left = performance.now();
      try {
        return await work();
      } finally {
        // From the first that left to the last that came back: two at once are away one time.
        if (--away === 0) c.set('awayMs', (c.get('awayMs') ?? 0) + performance.now() - left);
        const back = await inLine(AWAY_BACK_MS);
        if (typeof back === 'function') {
          own(); // two calls in one request to /mcp come back each on its own: it keeps one slot
          own = back;
        }
      }
    });
    try {
      await next();
    } finally {
      own();
    }
  };
}
