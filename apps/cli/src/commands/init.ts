import { spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type ClientName, clients, type McpServer } from '../agents/index.ts';
import { apiUrl, CliError, type Command, type Io } from '../client.ts';
import { configDir } from '../config.ts';
import { CLI, scopeFlags } from '../fail-open.ts';
import { findRepoRoot } from '../rules/sync.ts';
import { badScopePath, SCOPE_FILE, SCOPE_MAX, SCOPE_RULE, writeScope } from '../scope.ts';
import { syncLines, syncSkills } from '../skills/sync.ts';

const USAGE =
  'Usage: onebrain init [--client claude-code|codex|cursor|gemini]... [--scope <path>]... [--share-captures | --no-share-captures] [--skip-hook] [--skip-skills]';

// The hook's last word: --private (the default) keeps captures the person's own, whatever the
// workspace's capture folder; --share-captures lets them follow it. A hook with neither (written
// before this choice existed) keeps them private too.
const SHARE = '--share-captures';
const NO_SHARE = '--no-share-captures';
const PRIVATE = '--private';
const PRIVATE_LINE = 'Session captures stay private to you.';
const SHARED_LINE = "Session captures go to the workspace's capture folder when one is set.";

const NAMES = Object.keys(clients) as ClientName[];
const isClient = (name: string): name is ClientName => NAMES.includes(name as ClientName);
const tilde = (home: string, path: string) =>
  path.startsWith(home) ? `~${path.slice(home.length)}` : path;

/** The clients whose sessions the One Brain Mac app can upload itself. */
const DESKTOP_CAPTURES: ClientName[] = ['claude-code', 'codex', 'cursor'];
/** How long the app's marker is believed after the app last wrote it. */
const DESKTOP_SEEN_MS = 7 * 24 * 3600_000;

/** True while a process with this id runs (EPERM: it runs, as another user). */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The clients whose sessions the Mac app captures now, by its marker
 * ~/.config/onebrain/desktop.json:
 * { "sessions": true, "tools": [...], "seenAt": "<time>", "pid": <n> }.
 * The app lists the tools it captures (switched on there, and found) and writes the time at
 * start, at each change and once a day while it runs, so the marker of an app that is gone goes
 * stale by itself: nothing is the app's once `seenAt` is 7 days from now. A marker from before
 * the list has neither: all three tools, never seen, so stale at once. A marker with a `pid` is
 * the app's only while that process runs, so one a crash or a forced quit left behind is nobody's.
 */
function desktopCaptures(home: string): ClientName[] {
  try {
    const marker = JSON.parse(readFileSync(join(configDir(home), 'desktop.json'), 'utf8')) as {
      sessions?: unknown;
      tools?: unknown;
      seenAt?: unknown;
      pid?: unknown;
    } | null;
    if (marker?.sessions !== true) return [];
    // The app's process: a marker a crash or a forced quit left behind is nobody's at once.
    if (typeof marker.pid === 'number' && !alive(marker.pid)) return [];
    const seenAt = typeof marker.seenAt === 'string' ? Date.parse(marker.seenAt) : Number.NaN;
    if (!(Math.abs(Date.now() - seenAt) < DESKTOP_SEEN_MS)) return [];
    const { tools } = marker;
    return Array.isArray(tools)
      ? DESKTOP_CAPTURES.filter((name) => tools.includes(name))
      : DESKTOP_CAPTURES;
  } catch {
    return [];
  }
}

/**
 * Called by a client's session-end hook (`init hook <client> [--private | --share-captures]`):
 * starts `capture` in the background and exits 0 whatever happens. The capture is --private
 * unless the hook says --share-captures. For a client the One Brain Mac app captures now
 * (desktop.json), it does nothing.
 */
export async function handleHook(
  args: string[],
  io: Io,
  startCapture: (args: string[]) => void = spawnCapture(io),
): Promise<number> {
  try {
    const [name = '', ...flags] = args;
    if (!isClient(name)) return 0;
    // The Mac app uploads this session itself; a second upload could land somewhere else.
    if (desktopCaptures(io.home).includes(name)) return 0;
    const input = await io.readStdin();
    const session = input === null ? null : clients[name].readHook(input);
    if (session) {
      startCapture([
        'capture',
        session.transcriptPath,
        '--ref',
        `${name}:${session.sessionId}`,
        ...(flags.includes(SHARE) ? [] : [PRIVATE]),
      ]);
    }
  } catch {}
  return 0;
}

const spawnCapture = (io: Io) => (args: string[]) => {
  mkdirSync(configDir(io.home), { recursive: true });
  const log = openSync(join(configDir(io.home), 'capture.log'), 'a');
  spawn(process.execPath, [CLI, ...args], { detached: true, stdio: ['ignore', log, log] }).unref();
};

export default {
  name: 'init',
  describe: `Set up your AI clients: the One Brain MCP server, your skills, a session-start hook that prints the brief, a prompt hook that prints what One Brain knows about each prompt, and a session-end hook that captures each session, private to you unless you pass ${SHARE}. A key limited to a path prefix, or a workspace agent's key, cannot hold private captures, so it needs ${SHARE} and a workspace capture folder it may write. --scope <path> saves the folders this repository's brief and recall cover in ${SCOPE_FILE} at its root.\n\n${USAGE}`,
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
    // Shared only when the person says so on this machine: the flag, else a hook that already does.
    const kept =
      values['share-captures'] === undefined &&
      names.some((name) => clients[name].installedHook(io.home, io.env)?.endsWith(` ${SHARE}`));
    const share = values['share-captures'] ?? kept;
    let hooked = false;
    let failed = false;
    for (const name of names) {
      const client = clients[name];
      try {
        const parts = [
          `MCP server in ${tilde(io.home, client.registerMcp(io.home, server, io.env))}`,
        ];
        if (!values['skip-hook']) {
          const command = `"${process.execPath}" "${CLI}" init hook ${name} ${share ? SHARE : PRIVATE}`;
          const file = client.installHook(io.home, command, io.env);
          if (file) hooked = true;
          parts.push(
            file
              ? `session-end hook in ${tilde(io.home, file)}${client.hookNote ? ` (${client.hookNote})` : ''}`
              : `no session-end hook (${client.label} has no such event)`,
          );
          const context = client.installContextHooks?.(
            io.home,
            {
              start: `"${process.execPath}" "${CLI}" context --hook ${name}`,
              prompt: `"${process.execPath}" "${CLI}" recall --hook ${name}`,
            },
            io.env,
          );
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
      io.stdout(`${share ? SHARED_LINE : PRIVATE_LINE}${note}\n`);
    }
    if (root !== null) {
      writeScope(root, scope);
      io.stdout(`Scope ${scope.join(', ')} saved in ${tilde(io.home, join(root, SCOPE_FILE))}\n`);
    }

    if (!values['skip-skills']) {
      const result = await syncSkills(io);
      io.stdout(`${syncLines(result).join('\n')}\n`);
      if (result.failed.length > 0) failed = true;
    }
    return failed ? 1 : 0;
  },
} satisfies Command;
