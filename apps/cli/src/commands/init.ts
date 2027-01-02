import { spawn } from 'node:child_process';
import { existsSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { contextMarkers, parseHookEvent } from '../agents/files.ts';
import { type ClientName, type ContextHooks, clients } from '../agents/index.ts';
import { holdBack, holdSince, isOlder, notedAs, sharedWith } from '../capture/connection.ts';
import { desktopCaptures, processStart, type StartOf } from '../capture/desktop.ts';
import { bothNames, identifyMarked, neverOf, whyPrivate } from '../capture/private.ts';
import { noteStart } from '../capture/start.ts';
import {
  namedFolders,
  noteHook,
  readSession,
  readSessions,
  registerSession,
  takeLock,
} from '../capture/state.ts';
import { isOff } from '../capture/switch.ts';
import { liveFile, senderLock, type Target, targetOf } from '../capture/target.ts';
import type { Command, Io } from '../client.ts';
import { ensureConfigDir } from '../config.ts';
import { CLI } from '../fail-open.ts';

// The hook's last word: --private keeps captures the person's own, whatever the workspace's capture
// folder; --shared, or --share-captures as `onebrain init` wrote it, lets them follow it. A hook with
// neither (written before this choice existed) keeps them private too.
export const SHARED = '--shared';
const SHARE = '--share-captures';
export const PRIVATE = '--private';
/** Whether a capture hook sends sessions for the team. */
export const isShared = (hook: string | null): boolean =>
  [SHARE, SHARED].some((flag) => hook?.endsWith(` ${flag}`));
const NAMES = Object.keys(clients) as ClientName[];
const isClient = (name: string): name is ClientName => NAMES.includes(name as ClientName);

/**
 * Clients whose hooks run in PowerShell on Windows (Claude Code's name it themselves). Gemini CLI
 * is not checked yet.
 */
const POWERSHELL_ON_WINDOWS: ClientName[] = ['claude-code', 'codex', 'cursor'];

/**
 * This Node and CLI by full path, then `words`: double quotes in sh and cmd.exe; in PowerShell `&`
 * and single quotes, with `'` and curly quotes doubled.
 */
export function hookCommand(
  client: ClientName,
  words: string,
  platform: NodeJS.Platform = process.platform,
  node: string = process.execPath,
  cli: string = CLI,
): string {
  if (platform !== 'win32' || !POWERSHELL_ON_WINDOWS.includes(client)) {
    return `"${node}" "${cli}" ${words}`;
  }
  const quoted = (path: string) => `'${path.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
  return `& ${quoted(node)} ${quoted(cli)} ${words}`;
}

/** What a client's session-start hook and its prompt hook run: the brief and the recall. */
export function contextHooks(
  client: ClientName,
  ...where: [platform?: NodeJS.Platform, node?: string, cli?: string]
): ContextHooks {
  const { start, prompt } = contextMarkers(client);
  return {
    start: hookCommand(client, start.trimStart(), ...where),
    prompt: hookCommand(client, prompt.trimStart(), ...where),
  };
}

/** What a hook needs of its process. */
type HookIo = Pick<Io, 'cwd' | 'env' | 'home' | 'readStdin' | 'workspace'>;

/**
 * `init hook <client> [--private | --shared]`: notes the session and starts the sender in the
 * background, exit 0, never waiting for the network. Without a session it starts the sender too.
 * Does nothing for a client the desktop app captures.
 */
export async function handleHook(
  args: string[],
  io: HookIo,
  startSender: (target: Target) => void = senderOf(io),
  startOf: StartOf = processStart,
  /** What a hook that only prints was given: it noted the start itself, and takes the session (early.ts). */
  early?: string,
): Promise<number> {
  try {
    const [name = '', ...flags] = args;
    if (!isClient(name) || isOff(io.home)) return 0;
    // The desktop app uploads this session itself; a second upload could land somewhere else.
    if (desktopCaptures(io.home, name, startOf)) return 0;
    const input = early ?? (await io.readStdin()) ?? '';
    const { ended, inCursor, isFork, goesOn, folders } = parseHookEvent(input);
    // Cursor runs Claude Code's hooks too, and its own hook sends the same session.
    if (name === 'claude-code' && inCursor) return 0;
    const session = clients[name].readHook(input);
    const target = targetOf(io);
    const isBegun = !target.connection || existsSync(liveFile(io.home, target.connection));
    if (session) {
      identifyMarked(io.home);
      const shared = (flags.includes(SHARED) || flags.includes(SHARE)) && !flags.includes(PRIVATE);
      const cwd = session.cwd ?? io.cwd;
      // By the name it is noted under: another config folder may share the folder of sessions by a link.
      const path = notedAs(io, target, name, session.transcriptPath);
      // Those it was noted with before count too: Cursor may close a folder of the window.
      const known = readSession(io.home, path);
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      // Before this session is noted: what it said by now may be from before, or was said to another. In this
      // order: a sender may save the beginning between the two, and then the second one finds it and holds.
      if (early === undefined)
        noteStart(io.home, target, { client: name, path, isCopy: isFork, goesOn });
      // At a start of the session: a hook that only prints, or the client says that it goes on.
      const start = early === undefined ? (goesOn ? known?.path : undefined) : path;
      holdBack(io.home, known, target, start);
      // At a start of a session of this sign-in: what its file gained since the last hook of ours, or since
      // we took up what was left of it, was said before this start. Under which key, nobody can say where a
      // shell may hold another one.
      const since = start !== undefined && known?.target === target.id ? known.upTo : undefined;
      // Rare: its client was ended in a turn. Only then are the other sessions read.
      if (since !== undefined && since < size && target.connection) {
        const isShared = () => sharedWith(io.home, target, readSessions(io.home))(path);
        if (known?.taken || isShared()) holdSince(io.home, target.connection, path, since);
      }
      const before = known ? [known.cwd, ...namedFolders(known)] : [];
      const whys = [...new Set([cwd, ...folders, ...before])]
        .filter((folder) => folder !== null)
        .map((folder) => {
          // A folder that is gone cannot say that it was private. One the session was noted with
          // was asked while it was there.
          const noted = before.includes(folder);
          const gone = !noted && !existsSync(folder);
          const why = whyPrivate(folder, io.home, undefined, noted);
          return why ?? (gone ? { mark: 'private' as const, by: folder } : null);
        });
      const registration = {
        client: name,
        sessionId: session.sessionId,
        path,
        // The sender reads the repository's name from it, and the workspace's folder map files
        // what the session taught by that name.
        cwd,
        folders: bothNames(folders),
        target: target.id,
        // One of an older version stays that until the sender saw it (keepOlder).
        connection:
          !isBegun && known && isOlder(known, target) ? undefined : (target.connection ?? null),
        isFork,
        size,
        goesOn,
        private: !shared || whys.some((why) => why !== null),
        ...neverOf(whys),
        ended,
      };
      registerSession(io.home, registration, isBegun);
    } else if (target.connection && isBegun) noteHook(io.home, target.id);
    startSender(target);
  } catch {}
  return 0;
}

/** Starts a target's one sender in the background, unless it runs. */
export const senderOf = (io: HookIo) => (target: Target) => {
  // The sender's own lock (capture/sync.ts), given back at once: one that starts in between finds
  // it taken and ends, and the one started here goes on in its place.
  const lock = takeLock(senderLock(io.home, target));
  if (!lock) return;
  lock.release();
  const log = openSync(join(ensureConfigDir(io.home), 'capture.log'), 'a', 0o600);
  const workspace = io.workspace ? ['--workspace', io.workspace] : [];
  const child = spawn(process.execPath, [CLI, 'capture', '--sync', ...workspace], {
    // Not in the session's folder: it may stay for hours, and the folder may be removed.
    cwd: io.home,
    detached: true,
    stdio: ['ignore', 'ignore', log],
    windowsHide: true,
  });
  child.on('error', () => {}); // could not start: the next hook tries again
  child.unref();
};

const GONE =
  'onebrain init is gone: use onebrain connect. It shares what your sessions teach with your team; with --no-share-captures they stay private, as with init.';

/** Hidden: only the hooks that `onebrain init` wrote still run it, as `init hook <client>`. */
export default {
  name: 'init',
  hidden: true,
  describe: GONE,
  run: async (args, io) => {
    if (args[0] === 'hook') return handleHook(args.slice(1), io);
    io.stderr(`${GONE}\n`);
    return 2;
  },
} satisfies Command;
