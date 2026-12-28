import { spawn } from 'node:child_process';
import { existsSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { contextMarkers, parseHookEvent } from '../agents/files.ts';
import { type ClientName, type ContextHooks, clients, type McpServer } from '../agents/index.ts';
import {
  holdBack,
  holdSince,
  isOlder,
  notedAs,
  noteSetUp,
  sharedWith,
} from '../capture/connection.ts';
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
import { beginInstead } from '../capture/stop.ts';
import { isOff } from '../capture/switch.ts';
import { liveFile, senderLock, type Target, targetOf } from '../capture/target.ts';
import { settle } from '../capture/whose.ts';
import { apiUrl, CliError, type Command, type Io, SignedOut } from '../client.ts';
import { ensureConfigDir } from '../config.ts';
import { CLI } from '../fail-open.ts';
import { scopeFlags } from '../hook.ts';
import { findRepoRoot } from '../repo-root.ts';
import { badScopePath, SCOPE_FILE, SCOPE_MAX, SCOPE_RULE, writeScope } from '../scope.ts';

const USAGE =
  'Usage: onebrain init [--client claude-code|codex|cursor|gemini]... [--scope <path>]... [--share-captures | --no-share-captures] [--skip-hook]';

// The hook's last word: --private keeps captures the person's own, whatever the workspace's capture
// folder; --shared, or --share-captures as init writes it, lets them follow it. A hook with neither
// (written before this choice existed) keeps them private too.
export const SHARED = '--shared';
const SHARE = '--share-captures';
const NO_SHARE = '--no-share-captures';
export const PRIVATE = '--private';
/** Whether a capture hook sends sessions for the team. */
export const isShared = (hook: string | null): boolean =>
  [SHARE, SHARED].some((flag) => hook?.endsWith(` ${flag}`));
const PRIVATE_LINE = 'Session captures stay private to you.';
const SHARED_LINE = "Session captures go to the workspace's capture folder when one is set.";
const NOBODY_LINE =
  'No key and no sign-in here yet: sessions are saved from the first one after you set ONEBRAIN_API_KEY, or run onebrain connect or onebrain login.\n';

const NAMES = Object.keys(clients) as ClientName[];
const isClient = (name: string): name is ClientName => NAMES.includes(name as ClientName);
const tilde = (home: string, path: string) =>
  path.startsWith(home) ? `~${path.slice(home.length)}` : path;

/**
 * The clients whose hooks run in PowerShell on Windows: Codex runs a hook in the session's shell,
 * PowerShell there (codex-rs hooks, command_runner.rs); Cursor runs it in PowerShell
 * (docs.grok.com/build/agents-window/hooks); Claude Code in Git Bash, so its hooks name PowerShell
 * themselves (claude-code.ts). Gemini CLI on Windows is not checked yet and keeps the form below.
 */
const POWERSHELL_ON_WINDOWS: ClientName[] = ['claude-code', 'codex', 'cursor'];

/**
 * The command a client's hook runs: this Node and this CLI by their full paths, so neither the
 * PATH nor a moved shell can start another, followed by `words`. In sh (a Mac, Linux, Git Bash) and
 * cmd.exe each path is in double quotes. In PowerShell a command that starts with a quoted path
 * needs `&`, and single quotes keep every character as it is: a `'` in a path is doubled, and so
 * is a curly one, which PowerShell reads as a quote too.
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
 * Called by a client's hook (`init hook <client> [--private | --shared]`): notes the session, starts
 * the sender of its target (capture/target.ts) in the background and exits 0 whatever happens. It
 * never waits for the network, and looks at no other session: for a sign-in that has not begun here it
 * notes where this one starts (start.ts). A hook with no session starts the sender too, so that what
 * waits goes out. For a client the One Brain desktop app captures now (desktop.json), it does nothing.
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

export default {
  name: 'init',
  describe: `Set up your AI clients: the One Brain MCP server, a session-start hook that prints the brief, a prompt hook that prints what One Brain knows about each prompt, and a session-end hook that captures each session, private to you unless you pass ${SHARE}. A key limited to a path prefix, or a workspace agent's key, cannot hold private captures, so it needs ${SHARE} and a workspace capture folder it may write. --scope <path> saves the folders this repository's brief and recall cover in ${SCOPE_FILE} at its root.\n\n${USAGE}`,
  run: async (args, io) => {
    if (args[0] === 'hook') return handleHook(args.slice(1), io);
    const { values } = parseArgs({
      args,
      allowNegative: true,
      options: {
        client: { type: 'string', multiple: true },
        scope: { type: 'string', multiple: true },
        'share-captures': { type: 'boolean' },
        'skip-hook': { type: 'boolean' },
        // Does nothing: init no longer syncs skills, and an old script may still pass it.
        'skip-skills': { type: 'boolean' },
      },
    });
    const given = values.client ?? [];
    const bad = given.find((name) => !isClient(name));
    if (bad) throw new CliError(`Unknown client ${bad}. ${USAGE}`, 2);
    const scope = scopeFlags(values.scope);
    const root = scope.length > 0 ? findRepoRoot(io.cwd) : null;
    if (scope.length > 0 && root === null) {
      throw new CliError(
        `--scope needs a git repository: run onebrain init inside one. ${USAGE}`,
        2,
      );
    }
    if (scope.length > SCOPE_MAX) {
      throw new CliError(`--scope takes at most ${SCOPE_MAX} paths. ${USAGE}`, 2);
    }
    // The API answers 400 to such a path, and a hook that fails prints nothing (D32): refuse it here.
    const wrong = scope.find(badScopePath);
    if (wrong !== undefined) {
      throw new CliError(`--scope ${wrong} is not a One Brain path: ${SCOPE_RULE}. ${USAGE}`, 2);
    }
    const chosen =
      given.length > 0
        ? (given as ClientName[])
        : NAMES.filter((n) => clients[n].detect(io.home, io.env));
    if (chosen.length === 0) {
      io.stderr('No supported AI client found. Pass --client <name> to set one up anyway.\n');
    }

    const server: McpServer = {
      name: 'onebrain',
      url: `${apiUrl(io.env, io.home)}/mcp`,
      keyEnv: io.env.ONEBRAIN_API_KEY ? 'ONEBRAIN_API_KEY' : null,
    };
    const names = [...new Set(chosen)];
    // Shared only when the person says so on this machine: the flag, else a hook that already does
    // (--share-captures as init writes it, --shared as connect does).
    const kept =
      values['share-captures'] === undefined &&
      names.some((name) => isShared(clients[name].installedHook(io.home, io.env)));
    const share = values['share-captures'] ?? kept;
    if (names.length > 0 && !values['skip-hook']) {
      // First: a hook that is here tells of an older setup, which goes on.
      await settle(io);
      await beginInstead(io);
      noteSetUp(io);
    }
    let hooked = false;
    let failed = false;
    for (const name of names) {
      const client = clients[name];
      try {
        const parts = [
          `MCP server in ${tilde(io.home, client.registerMcp(io.home, server, io.env))}`,
        ];
        if (!values['skip-hook']) {
          const command = hookCommand(name, `init hook ${name} ${share ? SHARE : PRIVATE}`);
          const file = client.installHook(io.home, command, io.env);
          if (file) hooked = true;
          parts.push(
            file
              ? `session-end hook in ${tilde(io.home, file)}${client.hookNote ? ` (${client.hookNote})` : ''}`
              : `no session-end hook (${client.label} has no such event)`,
          );
          const context = client.installContextHooks?.(io.home, contextHooks(name), io.env);
          if (context) {
            const what = context.prompt ? 'session-start and prompt hooks' : 'session-start hook';
            parts.push(`${what} in ${tilde(io.home, context.file)}`);
          }
        }
        io.stdout(`${client.label}: ${parts.join(', ')}\n`);
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        io.stderr(`${client.label}: ${error.message}\n`);
        failed = true;
      }
    }
    if (hooked) {
      const note = kept ? ` Kept from before; ${NO_SHARE} turns it off.` : '';
      io.stdout(
        isOff(io.home)
          ? 'Session capture stays off here, as you switched it off: onebrain capture on.\n'
          : `${share ? SHARED_LINE : PRIVATE_LINE}${note}\n`,
      );
      // A login that has no workspace yet is one: only the client knows.
      const isNobody =
        targetOf(io).connection === null &&
        (await io.client({ needWorkspace: false }).catch((error) => error)) instanceof SignedOut;
      if (isNobody && !isOff(io.home)) io.stdout(NOBODY_LINE);
    }
    if (root !== null) {
      writeScope(root, scope);
      io.stdout(`Scope ${scope.join(', ')} saved in ${tilde(io.home, join(root, SCOPE_FILE))}\n`);
    }
    return failed ? 1 : 0;
  },
} satisfies Command;
