// onebrain capture on, off and status: the capture of sessions without the rest of onebrain connect,
// for a machine that has its key already. It adds no MCP server and no hook that prints anything, and
// brings in no memories.
import { sep } from 'node:path';
import { filesOf, findFolders, type HarnessFolder } from '../agents/folders.ts';
import { clients } from '../agents/index.ts';
import { hasLedger, useLedger } from '../agents/ledger.ts';
import { noteSetUp } from '../capture/connection.ts';
import { scriptKeptPrivate } from '../capture/from-script.ts';
import { knownSettings } from '../capture/settings.ts';
import { captureStatus } from '../capture/state.ts';
import { beginInstead } from '../capture/stop.ts';
import { isOff, setOff } from '../capture/switch.ts';
import { targetOf } from '../capture/target.ts';
import { settle } from '../capture/whose.ts';
import { CliError, chosenSignIn, type Io, unwrap } from '../client.ts';
import { contextHooks, hookCommand, isShared, PRIVATE, SHARED } from '../commands/init.ts';
import { captureLines } from '../commands/status.ts';
import { installDir } from '../config.ts';
import { CLI } from '../fail-open.ts';
import { installCli, isTemporary, lastingNode, versionIn } from './install.ts';
import { explain } from './key.ts';
import {
  few,
  KEEP_TO_YOURSELF,
  markLeftOut,
  NO_FOLDER,
  saidLeftOut,
  saidWaiting,
  scriptAtWork,
  sharing,
  takeOver,
  tilde,
} from './takeover.ts';
import { readUpkeep } from './update.ts';

/** npx and pnpm dlx keep a package in a cache that is emptied, and a machine may have a copy to use. */
const isPassing = (home: string) =>
  versionIn(installDir(home)) !== null ||
  isTemporary(CLI) ||
  [`${sep}_npx${sep}`, `${sep}dlx${sep}`, `${sep}dlx-`].some((part) => CLI.includes(part));

/** Each folder whose settings hold the hooks, by its real settings file: many may share one. */
const hookedFolders = ({ home, env }: Io) =>
  findFolders(home, env).filter((folder) => folder.ownsHooks);

const hookOf = ({ home }: Io, { client, env }: HarnessFolder) =>
  clients[client].installedHook(home, env);

/** Whether a client here sends its sessions by a hook of ours. */
export const isHooked = (io: Io) => hookedFolders(io).some((folder) => hookOf(io, folder) !== null);

/** `Claude Code (2 folders), Codex` */
function namesOf(folders: HarnessFolder[]): string {
  const counts = new Map<string, number>();
  for (const { client } of folders) {
    const { label } = clients[client];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, n]) => (n > 1 ? `${label} (${n} folders)` : label)).join(', ');
}

/** On a connected machine onebrain disconnect puts the files that are changed from here on back. */
const keepRecord = (home: string) => {
  if (hasLedger(home)) useLedger(home);
};

/** Does `step` for each folder. A file that cannot be changed is answered with why, and stops no other. */
function forEach(
  home: string,
  folders: HarnessFolder[],
  step: (folder: HarnessFolder) => void,
  /** Which of a folder's files the step writes: the one named when it cannot. */
  what: 'hooks' | 'server' = 'hooks',
) {
  const done: HarnessFolder[] = [];
  const failed: { path: string; why: string }[] = [];
  for (const folder of folders) {
    try {
      step(folder);
      done.push(folder);
    } catch (error) {
      if (!(error instanceof CliError) && !(error as NodeJS.ErrnoException).syscall) throw error;
      failed.push({ path: filesOf(home, folder)[what], why: explain(error) });
    }
  }
  return { done, failed };
}

/**
 * Takes the capture hooks out of these folders' settings files, whatever put them there. Answers the
 * files it changed, and those it could not. onebrain disconnect does it too.
 */
export function takeHooksOut(home: string, folders: HarnessFolder[]) {
  const changed: string[] = [];
  const { failed } = forEach(home, folders, ({ client, env }) => {
    changed.push(...clients[client].removeCaptureHooks(home, env));
  });
  return { changed, failed };
}

/** What the server says of the key here: an older one only the folder, and then nothing more is known. */
type KeyLimits = { captureFolder: string | null; takesSessions?: boolean; onlyIn?: string | null };

/**
 * Why the server refuses this key's shared or private sessions, or null. `named`: the folder
 * ONEBRAIN_CAPTURE_FOLDER gives instead of the team's.
 */
function whyRefused(limits: KeyLimits, share: boolean, named = '') {
  const { captureFolder, takesSessions, onlyIn } = limits;
  if (takesSessions === false) return 'it may not save memories and sessions';
  if (!onlyIn) return null;
  if (share && named) {
    const isInside = named === onlyIn || named.startsWith(`${onlyIn}/`);
    return isInside
      ? null
      : `it is limited to ${onlyIn}, and ONEBRAIN_CAPTURE_FOLDER names ${named}`;
  }
  if (share && captureFolder !== null) return null;
  return share
    ? `it is limited to ${onlyIn}, where there is no folder for shared sessions that it may write in`
    : `it is limited to ${onlyIn}, and private sessions have no place there`;
}

const WHICH_KEY =
  'Taking the key in ONEBRAIN_API_KEY. What sessions teach is shared with your team, unless they were private here before or you pass --no-share-captures. To sign in as a person instead, in the browser: unset that variable, then run onebrain connect again.\n';

/**
 * `tools`: this is `onebrain connect` on a machine whose key is in the environment, so the One Brain
 * tools, the brief and the recall go in too, and what is switched off stays off.
 */
export async function captureOn(
  io: Io,
  said: boolean | undefined,
  tools = false,
  update?: boolean,
): Promise<number> {
  const { home, env } = io;
  const again = `onebrain ${tools ? 'connect' : 'capture on'}`;
  // Before the key is asked about, so that one that does not work leaves the way in here too.
  if (tools) io.stdout(WHICH_KEY);
  if (update)
    io.stderr('--update does nothing here: by an environment key nothing updates itself.\n');
  // Asked before anything changes: with a key that does not work, nothing would ever go up.
  const { limits, workspace } = await (async () => {
    const { api, workspace } = await io.client();
    const params = { path: { workspace } };
    const answer = await api.GET('/v1/workspaces/{workspace}/capture/config', { params });
    const limits: KeyLimits = unwrap(answer);
    return { limits, workspace };
  })().catch((error) => {
    throw new CliError(`Nothing was changed. ${explain(error)}`);
  });

  const orStop = (off: string | null) => {
    if (off === null) return;
    throw new CliError(`Sessions are not captured yet. ${off} Then run ${again} again.`);
  };
  const leftOut = markLeftOut(home);
  orStop(leftOut.off ?? scriptAtWork());
  await settle(io, 3);
  const begun = await beginInstead(io, true);
  noteSetUp(io);
  const { url } = chosenSignIn(io);
  const script = takeOver(home, { env, target: targetOf(io), url, workspace });
  orStop(script.off);
  const { node, cli } = isPassing(home) ? installCli(home) : { node: lastingNode(), cli: CLI };
  const folders = hookedFolders(io);
  const share = sharing(home, folders, said, scriptKeptPrivate(home));
  const isTeams = (one: HarnessFolder) => share.get(one) ?? false;
  // With the record, onebrain disconnect puts back all that connect wrote.
  if (tools) useLedger(home);
  else keepRecord(home);
  // The key itself is in no file: each client reads the variable.
  const server = { name: 'onebrain' as const, url: `${url}/mcp`, keyEnv: 'ONEBRAIN_API_KEY' };
  const register = ({ client, env }: HarnessFolder) =>
    clients[client].registerMcp(home, server, env);
  const servers = forEach(home, tools ? findFolders(home, env) : [], register, 'server');
  const { done, failed: stuck } = forEach(home, folders, (one) => {
    if (tools) {
      const context = contextHooks(one.client, process.platform, node, cli);
      clients[one.client].installContextHooks(home, context, one.env);
    }
    const words = `init hook ${one.client} ${isTeams(one) ? SHARED : PRIVATE}`;
    const command = hookCommand(one.client, words, process.platform, node, cli);
    clients[one.client].installCaptureHooks(home, command, one.env);
  });
  // One file may hold both: named once.
  const broken = [...servers.failed, ...stuck];
  const failed = [...new Set(broken.map(({ path, why }) => `${tilde(home, path)}: ${why}`))];
  if (done.length === 0) {
    throw new CliError(
      failed.length > 0
        ? `No AI client could be set up. ${few(failed)}`
        : `No AI client is here yet. Install Claude Code, Codex, Cursor or Gemini CLI, then run ${again} again.`,
    );
  }
  if (!tools) setOff(home, false);

  const lines = [
    isOff(home)
      ? 'Session capture stays off here, as you switched it off: onebrain capture on.'
      : `Session capture is on: ${namesOf(done)}.`,
  ];
  if (tools) {
    lines.unshift(
      failed.length === 0
        ? 'The One Brain tools, the brief and the recall are set up for each AI client here.'
        : 'The One Brain tools, the brief and the recall could not be set up everywhere: see below.',
    );
  }
  const { captureFolder: folder } = limits;
  // As the server reads a path: without the slashes around it.
  const named = (env.ONEBRAIN_CAPTURE_FOLDER ?? '').replace(/^[\s/]+|[\s/]+$/g, '');
  const [noShared, noPrivate] = [whyRefused(limits, true, named), whyRefused(limits, false)];
  if (done.some(isTeams)) {
    lines.push(
      noShared
        ? `But the server refuses every session sent with this key: ${noShared}.`
        : named
          ? `What your sessions teach is shared in ${named}, the folder that ONEBRAIN_CAPTURE_FOLDER names. It has to be there already, and this key has to be able to write in it. ${KEEP_TO_YOURSELF}`
          : folder === null
            ? `${NO_FOLDER} Those of a team agent are not taken until there is one.`
            : `What your sessions teach is shared with your team, in ${folder}. ${KEEP_TO_YOURSELF}`,
    );
  }
  if (!done.every(isTeams) && !(noShared && done.some(isTeams))) {
    const which = done.some(isTeams)
      ? 'In the folders that were private before, sessions'
      : 'Sessions';
    lines.push(
      noPrivate
        ? `${which} are kept private, and the server refuses those sent with this key: ${noPrivate}.${noShared ? '' : ` To share them with your team: ${again} --share-captures`}`
        : `${which} stay private to you. To share them with your team: onebrain capture on --share-captures`,
    );
  }
  if (leftOut.dirs.length > 0) lines.push(saidLeftOut(home, leftOut.dirs));
  lines.push(...saidWaiting(begun, script));
  const refused = done.some((one) => (isTeams(one) ? noShared : noPrivate));
  const todo = [
    ...failed,
    ...(refused
      ? [
          'Use a key that may send them: onebrain connect gets one for your own machine, and an admin makes one for a team agent, or resumes one that is paused.',
        ]
      : []),
    ...(done.some(({ client }) => client === 'codex')
      ? ['Codex: open /hooks once and trust the new hooks.']
      : []),
    'Restart the AI sessions that are open now: they run without it.',
    ...['ONEBRAIN_API_KEY', 'ONEBRAIN_TOKEN']
      .filter((name) => env[name] && !chosenSignIn(io).device)
      .slice(0, 1)
      .map((name) => `The key comes from ${name}: set it where your AI clients start, too.`),
    ...(named && !noShared && done.some(isTeams)
      ? ['Set ONEBRAIN_CAPTURE_FOLDER where your AI clients start, too.']
      : []),
  ];
  lines.push('', 'Left for you:', ...todo.map((one) => `  - ${one}`));
  lines.push('', 'To switch it off: onebrain capture off.');
  io.stdout(`${lines.join('\n')}\n`);
  return failed.length > 0 ? 1 : 0;
}

export function captureOff(io: Io): number {
  const { home } = io;
  // First: whatever cannot be changed after it, nothing more is noted or sent.
  setOff(home, true);
  keepRecord(home);
  const { failed } = takeHooksOut(home, hookedFolders(io));
  const lines = [
    'Session capture is off here: nothing more is sent, also not from sessions that are open. Search, recall and saving go on as before.',
    'Switched on again, a session that goes on is sent from where it stopped, with what was said meanwhile. To keep a folder out for good: onebrain private --never.',
  ];
  if (readUpkeep(home)?.update) {
    lines.push('The onebrain command does not update itself while capture is off.');
  }
  for (const { path, why } of failed) {
    lines.push(`A hook that does nothing now is still in ${tilde(home, path)}: ${why}`);
  }
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

export function captureSays(io: Io): number {
  const status = captureStatus(io.home, targetOf(io));
  const hooked = hookedFolders(io).filter((folder) => hookOf(io, folder) !== null);
  const { sessions, quietMinutes } = knownSettings(io);
  const isPrivate = hooked.length > 0 && !hooked.some((folder) => isShared(hookOf(io, folder)));
  const lines = isOff(io.home)
    ? [] // captureLines says so
    : hooked.length === 0
      ? ['No AI client here captures its sessions by itself: onebrain capture on.']
      : [`Session capture is on: ${namesOf(hooked)}${isPrivate ? ', private to you' : ''}.`];
  lines.push(
    `The team's choice, as this machine last heard it: ${sessions === 'all' ? 'every session, automated runs too' : 'only sessions that a person drove'}, sent after ${quietMinutes === null ? '30 seconds' : quietMinutes === 1 ? '1 minute' : `${quietMinutes} minutes`} of quiet.`,
    ...captureLines(status),
  );
  io.stdout(`${lines.join('\n')}\n`);
  return status.stopped === null ? 0 : 1;
}
