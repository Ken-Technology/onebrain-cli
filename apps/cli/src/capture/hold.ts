import { chmodSync, rmSync, statSync } from 'node:fs';
import { type AgentOptions, get, Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { connect, createServer, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Io } from '../client.ts';
import { maskedSearch } from '../recall-ask.ts';
import {
  type Answer,
  LONGEST,
  linePath,
  NOTHING_ASKED,
  postSearch,
  recallTo,
  SCOPE_KEPT,
} from '../recall-line.ts';

/**
 * How often it checks its connection is still there; one a server ends sooner is not worth holding.
 */
const EVERY_MS = 60_000;
/** How long the server may take to open one. */
const OPEN_MS = 10_000;
/** It looked so much later than it should: the machine slept, and what was open then may be dead. */
const SLEPT_MS = 5_000;

export type Line = {
  /** Its socket, whose name says for which server, workspace and key it is. Null: there is none. */
  path: string | null;
  /** Ends it. A recall it took is still answered then. */
  end: () => void;
  /** False once the server cannot be reached or ends it soon. */
  holds: () => boolean;
  /** Whether prompts reach this one: it listens, and the socket at that path is its own. */
  isReached: () => boolean;
  /** How many questions it took. */
  asked: () => number;
};

/**
 * Keeps one connection to the server open and answers a prompt's recall over it (recall-line.ts),
 * one at a time; any other asks by itself. A keeper (recall-keep.ts) does the same where no sender
 * runs: whoever has the line keeps it, as a sender taking it over and leaving would drop it.
 */
export function holdLine(
  io: Pick<Io, 'env' | 'home' | 'workspace'>,
  { interfaces = networkInterfaces, everyMs = EVERY_MS, now = Date.now } = {},
): Line {
  const to = recallTo(io);
  const path = to && linePath(io, to);
  if (!to || !path) {
    return {
      path: null,
      end: () => {},
      holds: () => false,
      isReached: () => false,
      asked: () => 0,
    };
  }
  const { protocol, hostname, port } = to.at;
  const kept: AgentOptions = { keepAlive: true, keepAliveMsecs: EVERY_MS, maxSockets: 1 };
  const agent = protocol === 'https:' ? new HttpsAgent(kept) : new HttpAgent(kept);
  const via = { agent, protocol, host: hostname.replace(/^\[|\]$/g, ''), port };

  let busy: 'opening' | 'asking' | null = null;
  let ended = false;
  /** None could be opened, or the server ended the last one soon. Until one has rested long enough. */
  let lost = false;
  /** The connection at rest, and since when. Null: it is in use, or was ended here. */
  let rests: { socket: Socket; since: number } | null = null;
  let lookedAt = now();
  /** Another one has the line, or may have it: nobody said so yet. */
  let isOthers = true;
  /** Which file our socket is. */
  let own: number | undefined;
  let asked = 0;
  /** Whether this machine still has an address. Where it cannot say, a dead connection costs a wait. */
  const isOurs = (address: string | undefined) => {
    try {
      return Object.values(interfaces()).some((own) => own?.some((one) => one.address === address));
    } catch {
      return true;
    }
  };
  /** Whether a connection is open and at rest. One from before a sleep, or an address that is gone, is not. */
  const isOpen = () => {
    const slept = now() - lookedAt > everyMs + SLEPT_MS;
    lookedAt = now();
    const socket = Object.values(agent.freeSockets)
      .flat()
      .find((one) => !one?.destroyed);
    if (!socket) return false;
    if (!slept && isOurs(socket.localAddress)) return true;
    rests = null;
    socket.destroy();
    return false;
  };
  /** A connection stays open after a request, so it takes one that asks for nothing. */
  const open = () => {
    if (ended || busy) return;
    if (isOpen()) {
      if (rests && now() - rests.since >= everyMs) lost = false;
      return;
    }
    busy = 'opening';
    const request = get({ ...via, path: '/healthz', signal: AbortSignal.timeout(OPEN_MS) });
    request.on('response', (response) => response.resume());
    request
      .on('error', () => {})
      .on('close', () => {
        busy = null;
        // It is at rest a moment after its request is over.
        setImmediate(() => {
          if (!busy && !isOpen()) lost = true;
        });
      });
  };
  /**
   * A server may end a rested connection, and one ended here says so late: by then the next one may
   * be at rest.
   */
  function closed(this: Socket) {
    if (rests?.socket !== this) return;
    if (now() - rests.since < everyMs) lost = true;
    else open();
  }
  agent.on('free', (socket: Socket) => {
    rests = { socket, since: now() };
    socket.off('close', closed).once('close', closed);
  });

  const server = createServer((line) => {
    line.on('error', () => {});
    if (busy || !isOpen()) return void line.destroy();
    busy = 'asking';
    const gone = new AbortController();
    let waits = true;
    const over = () => {
      if (waits) busy = null;
      waits = false;
    };
    line.on('close', () => {
      const left = waits;
      over();
      gone.abort(); // nobody waits for it: the server stops looking
      if (left) open(); // that ended the connection
    });
    let body = '';
    /** Asks what came, without its secrets: this process has loaded what finds them. */
    const ask = async (): Promise<Answer> => {
      const masked = await maskedSearch(JSON.parse(body));
      if (masked === null) return NOTHING_ASKED;
      if ('bad' in masked) return SCOPE_KEPT;
      rests = null;
      return postSearch(to, JSON.stringify(masked), { ...via, signal: gone.signal });
    };
    line.setEncoding('utf8').on('data', (chunk) => {
      body += chunk;
      if (body.length > LONGEST) return void line.destroy();
      if (!body.endsWith('\n')) return;
      asked += 1;
      ask().then(
        (answer) => {
          over();
          line.end(JSON.stringify(answer));
        },
        () => line.destroy(),
      );
    });
    line.write('\n');
  });
  server.on('error', () => {}); // no line: every recall asks by itself
  const socketNow = () => {
    const file = statSync(path, { throwIfNoEntry: false })?.ino;
    statSync('/'); // after the stat of a socket, as after a pipe's, Node 22 loads no import by a link (readText)
    return file;
  };
  /** Takes the line, unless somebody answers there. The socket of one that was killed does not. */
  const take = () => {
    const other = connect(path);
    other.on('connect', () => {
      isOthers = true;
      other.destroy();
    });
    other.on('error', () => {
      isOthers = false;
      if (ended || server.listening) return;
      try {
        rmSync(path, { force: true });
        server.listen(path);
        chmodSync(path, 0o600);
        own = socketNow();
      } catch {}
      open();
    });
  };
  const look = () => (server.listening ? open() : take());
  take();
  const timer = setInterval(look, everyMs);
  return {
    path,
    end: () => {
      ended = true;
      clearInterval(timer);
      server.close();
      if (busy !== 'asking') agent.destroy();
    },
    holds: () => {
      timer.refresh(); // who asks every minute wakes the machine once for both
      // A keeper that took the line in the same moment put its socket in the place of ours. To close ours
      // deletes that one, by which the keeper ends: it asks isReached first, so only a sender comes here.
      if (server.listening && socketNow() !== own) {
        server.close();
        isOthers = true; // until take() knows
      }
      look();
      return isOthers || (server.listening && !lost);
    },
    isReached: () => server.listening && socketNow() === own,
    asked: () => asked,
  };
}
