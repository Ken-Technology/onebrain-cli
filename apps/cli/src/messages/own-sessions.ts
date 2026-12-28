import { existsSync, mkdirSync, readdirSync, statSync, watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { type OtherClient, OWNER } from './client-hooks.ts';
import { keepLine, type Line } from './line.ts';
import { forgetMail, heldBy, KEEP_DAYS, letHoldGo, mailDir, readCard, sweepMail } from './mail.ts';
import { folderSince } from './moved.ts';
import { STATE, stateOf, wordsIn } from './wake.ts';

/** How long before our own start a session may have been written to: the client started us then. */
const BEFORE_MS = 60_000;
/** How long a folder of another process is not read again, unless something says that it changed. */
const OTHERS_MS = 60_000;
/**
 * How long a new chat of Codex is left to the process that Codex started for it, by one that has a
 * chat already: that one has to start first when the prompt came with the command.
 */
const LEAVE_MS = 3_000;
/**
 * Between two looks whether the process that keeps a session of ours is gone. Then as long again: a
 * client ends it before it says that the session ended, and what ended nobody takes up.
 */
const GONE_MS = 2_000;

type Found = { session: string; dir: string; written: number; owner: string[] };
type Kept = {
  line: Line;
  /** Aborted when the session is no longer ours. It is over once its line is. */
  stop: AbortController;
  many: boolean;
  /** Whether its client can wait for an answer: a run of `cursor-agent -p` has no hook at its end. */
  waits: boolean;
};

/** Whose a call is. */
export type Sender = { line: Line; waits: boolean };

const isMany = ({ owner }: Found): boolean => owner[4] === 'many';
const timeOf = (dir: string, name: string): number =>
  statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0;

/**
 * The sessions of the client that started this process, each with its line (DEV-33728). Codex,
 * Cursor and Gemini CLI do not tell an MCP server which session it is for. Their hooks note in a
 * session's mail folder which process it belongs to (client-hooks.ts), and ours are the ones that
 * name our own parent. Never throws.
 *
 * `of` answers whose a call is: null for nobody's, and `several` where it can be one of several and
 * the client does not say which. Only Codex names the session, in _meta. What the model wrote as the
 * sender is no proof, and neither is that all others rest.
 *
 * Codex starts one of us for each chat, all below one background server, and nothing says which is
 * whose. The one that keeps a chat tells the server that it ended when the client ends the process:
 * so each keeps the one it was started for, else a terminal would lose its line with another one.
 *
 * What a session of Claude Code has beside this, and one of these does not:
 * - Addresses for its sub-agents. Theirs write with the address of the session, and see no messages.
 * - An address that goes along with /clear (moved.ts). Here the new chat is an agent of its own, and
 *   the one before has ended until somebody opens it again. So no folder gets another name, and no
 *   pointer is needed: `owner` says which process a session is in.
 * What a person writes on the message board reaches both the same way.
 */
export function keepSessions(options: {
  client: OtherClient;
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  signal: AbortSignal;
  warn: (code: string) => void;
  fetch?: typeof fetch;
  parentPid?: number;
  /** Milliseconds between two looks. Tests make them shorter. */
  looks?: number;
}): {
  of: (params: Record<string, unknown>) => Sender | 'several' | null;
  /** The folders of the sessions that were ours, for when messages are on again (off.ts). */
  folders: () => string[];
  /** Settles when all lines are over: at the signal, or because messages are off. */
  done: Promise<void>;
} {
  const { client, home, signal, looks = 10_000 } = options;
  const parentPid = String(options.parentPid ?? process.ppid);
  const since = Date.now() - BEFORE_MS;
  const dirOf = (session: string) => mailDir(home, client, session);
  const root = dirname(dirOf('any') as string);
  const kept = new Map<string, Kept>();
  /** Aborted once messages are off. */
  const off = new AbortController();
  let folders: string[] = [];
  /**
   * The folders of other processes, and until when each is not read again. A machine keeps those of a
   * week, and every `onebrain mcp` looks when any session starts.
   */
  const others = new Map<string, number>();
  /** The chats left to another process, and since when. */
  const left = new Map<string, number>();
  /** The folders of our sessions that another process keeps. */
  let elsewhere: string[] = [];
  /** Who kept a session at the look before, though it went on in our client since. */
  const late = new Map<string, number>();

  /** The sessions that are ours by their folder. */
  function find(): Map<string, Found> {
    const found: Found[] = [];
    const now = Date.now();
    for (const session of existsSync(root) ? readdirSync(root) : []) {
      if (now < (others.get(session) ?? 0)) continue;
      const dir = dirOf(session);
      const owner = (dir && wordsIn(dir, OWNER)?.split('\n')) || [];
      if (dir === null || owner[0] !== parentPid) {
        others.set(session, now + OTHERS_MS);
        continue;
      }
      // An old folder can name our parent's number too, from a process before it.
      const written = timeOf(dir, STATE);
      if (written < since || stateOf(dir) === 'ended') continue;
      found.push({ session, dir, written, owner });
    }
    // With one session at a time it is the newest: after /clear nobody says that the last one ended.
    const [newest] = found.sort((one, other) => other.written - one.written);
    const ours = newest && !isMany(newest) ? [newest] : found;
    return new Map(ours.map((one) => [one.session, one]));
  }
  /**
   * Who a session answers to. Started by an agent of Claude Code, that agent: what ONEBRAIN_PARENT
   * names is then the orchestrator of the agent. A sub-agent of it counts as the session it runs in,
   * for nothing in the environment tells the two apart.
   */
  function parentOf([, above, outer]: string[]): string | undefined {
    if (!outer) return above;
    const [session = '', claudePid] = outer.split(' ');
    const dir = folderSince(home, session, claudePid);
    return dir ? readCard(dir)?.address : undefined;
  }

  function keep(found: Found): void {
    const { session, owner } = found;
    const stop = new AbortController();
    const line = keepLine({
      ...options,
      cwd: owner[3] || options.cwd,
      signal: AbortSignal.any([signal, stop.signal]),
      waits: { look: looks },
      as: { client, session, parent: parentOf(owner), headless: owner[4] === 'headless' },
    });
    const waits = client !== 'cursor' || owner[4] !== 'headless';
    kept.set(session, { line, stop, many: isMany(found), waits });
    void line.done.then(() => {
      if (!stop.signal.aborted) return off.abort(); // messages are off
      kept.delete(session);
      look(); // it can be ours again
    });
  }

  /**
   * Whether another process keeps a session. One that had it before it went on in our client is made
   * to let go at the second look, if it did not itself.
   */
  function isElsewhere({ session, dir }: Found): boolean {
    const holder = heldBy(dir);
    if (holder === null || holder === process.pid) return false;
    if (timeOf(dir, 'held') >= timeOf(dir, OWNER)) late.delete(session);
    else if (late.get(session) !== holder) late.set(session, holder);
    else {
      letHoldGo(dir);
      return false;
    }
    return true;
  }

  /** Whether a session is left to another process for now. */
  function isLeft(session: string): boolean {
    if (client !== 'codex') return false;
    const keeps = [...kept.keys()].some((name) => {
      const holder = heldBy(dirOf(name) as string);
      return holder === null || holder === process.pid;
    });
    if (!keeps) return false;
    const wait = Math.min(looks, LEAVE_MS);
    const since = left.get(session);
    if (since !== undefined) return Date.now() - since < wait;
    left.set(session, Date.now());
    setTimeout(() => look(), wait + 5).unref();
    return true;
  }

  /** `sends`: the session a message is sent from, or all: also when another process keeps it or may. */
  function look(sends: string | true | null = null): void {
    if (signal.aborted || off.signal.aborted) return;
    try {
      const ours = find();
      for (const [session, { stop, many }] of kept) {
        if (ours.has(session)) continue;
        // Without its folder it is made again (line.ts), or messages are off and its line is over.
        const gone = !existsSync(join(dirOf(session) as string, OWNER));
        if (!gone || (ours.size > 0 && !many)) stop.abort();
      }
      elsewhere = [];
      for (const one of ours.values()) {
        const away = isElsewhere(one);
        if (kept.has(one.session)) continue;
        if (sends === true || sends === one.session || !(away || isLeft(one.session))) keep(one);
        else if (away) elsewhere.push(one.dir);
      }
    } catch {} // a folder that cannot be read now: the next look finds what is there
  }

  let soon: NodeJS.Timeout | undefined;
  const over = () => {
    clearInterval(looking);
    clearInterval(asking);
    clearTimeout(soon);
    watcher?.close();
  };
  const watcher = (() => {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      sweepMail(home, KEEP_DAYS);
      return watch(root, { persistent: false }, (_, name) => {
        // A hook writes the owner of a session beside its folder: s-1.4711 (client-hooks.ts).
        if (name) others.delete(name.replace(/\.\d+$/, ''));
        else others.clear();
        clearTimeout(soon);
        soon = setTimeout(() => look(), 20);
      }).on('error', () => {});
    } catch {
      return undefined; // the look every 10 seconds finds it too
    }
  })();
  const looking = setInterval(() => look(), looks);
  const gone = Math.min(looks, GONE_MS);
  const asking = setInterval(() => {
    if (!elsewhere.some((dir) => heldBy(dir) === null)) return;
    elsewhere = [];
    setTimeout(() => look(), gone).unref();
  }, gone);
  look();

  return {
    folders: () => folders,
    of: (params) => {
      others.clear(); // a second session that nobody told us of counts too
      const { sessionId } = (params._meta ?? {}) as { sessionId?: unknown };
      look(sessionId === undefined ? true : String(sessionId));
      const ours = [...kept].filter(([, { stop }]) => !stop.signal.aborted);
      if (sessionId !== undefined) return ours.find(([name]) => name === sessionId)?.[1] ?? null;
      return ours.length > 1 ? 'several' : (ours[0]?.[1] ?? null);
    },
    done: new Promise<void>((resolve) => {
      const end = async () => {
        over();
        const all = [...kept.values()];
        folders = [...kept.keys()].map((session) => dirOf(session) as string);
        // The others hear it here, and not with their own next contact.
        for (const { stop, line } of all) if (line.address() !== null) stop.abort();
        await Promise.all(all.map(({ line }) => line.done));
        if (off.signal.aborted) forgetMail(options); // the others of ours, whose lines are over now
        resolve();
      };
      const ending = AbortSignal.any([signal, off.signal]);
      if (ending.aborted) void end();
      else ending.addEventListener('abort', () => void end(), { once: true });
    }),
  };
}
