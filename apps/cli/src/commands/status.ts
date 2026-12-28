import { statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { hasCaptureHook } from '../agents/files.ts';
import { filesOf, findFolders } from '../agents/folders.ts';
import { clients } from '../agents/index.ts';
import { desktopCaptures, processStart } from '../capture/desktop.ts';
import { refusal, whyPrivate } from '../capture/private.ts';
import { isOwn, refusalOf } from '../capture/refusal.ts';
import { type CaptureStatus, captureStatus } from '../capture/state.ts';
import { targetOf } from '../capture/target.ts';
import {
  ApiError,
  CliError,
  type Command,
  chosenSignIn,
  type Io,
  type OneBrainClient,
  SignedOut,
  unwrap,
} from '../client.ts';
import { scriptAtWork, tilde } from '../connect/takeover.ts';
import { readDevice } from '../device.ts';
import { oneLine, printedJson } from '../hook.ts';

const USAGE = 'Usage: onebrain status [--json]';

/** How long one request may take: a server that takes it and never answers must not hold the command. */
const ANSWER_SECONDS = 10;
const bounded = ((input: string | URL | Request, init?: RequestInit) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(ANSWER_SECONDS * 1000) })) as typeof fetch;

async function getStatus(api: OneBrainClient, workspace: string) {
  const status = unwrap(
    await api.GET('/v1/workspaces/{workspace}/status', { params: { path: { workspace } } }),
  );
  // A 200 that is not One Brain's: a wifi login page, another server at this address.
  if (!Array.isArray(status?.problems) || !Array.isArray(status.machines)) {
    throw new SyntaxError('not a status');
  }
  return status;
}
type Status = Awaited<ReturnType<typeof getStatus>>;
type Machine = Status['machines'][number];

/** Whether two URLs name one server, as the CLI picks the device key by it (client.ts). */
const sameServer = (a: string, b: string) =>
  URL.canParse(a) &&
  URL.canParse(b) &&
  new URL(a).href.replace(/\/+$/, '') === new URL(b).href.replace(/\/+$/, '');

/** Said in the place of what the server would tell a key that may read. */
const NEEDS_READ =
  'This key may not read, so what the server needs and your machines are not shown.';

const minute = (at: string) => `${at.slice(0, 16).replace('T', ' ')} UTC`;
const day = (at: string) => at.slice(0, 10);
const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** A 401 that is no word of One Brain's own. */
const IN_THE_WAY =
  'something between this machine and the server answered in its place, as a wifi login page or a proxy does. It goes on by itself once that is out of the way.';

/** Why the server gave no status, as the end of a sentence. `keyed`: asked with this machine's key. */
function whyNot(error: unknown, keyed: boolean): string {
  if (error instanceof ApiError && error.status === 401) {
    if (!isOwn(401, { error })) return IN_THE_WAY;
    return keyed
      ? "the server no longer takes this machine's key. Connect it again."
      : 'the server does not take this sign-in.';
  }
  if (error instanceof ApiError) {
    return `the server answered with an error: ${error.message} (${error.code}).`;
  }
  if (error instanceof CliError) return error.message; // the keychain's or the sign-in service's own
  if (error instanceof Error && error.name === 'TimeoutError') {
    return `the server did not answer in ${ANSWER_SECONDS} seconds.`;
  }
  if (error instanceof TypeError && error.message === 'fetch failed') {
    return 'the server cannot be reached.';
  }
  return 'the server did not answer as One Brain does. Check the address, and that no wifi login page is in the way.';
}

/**
 * That device.json names a workspace this machine's key is not for, as after a mistake by hand or by a setup
 * script: the server knows the key and refuses the workspace. What is said meanwhile is said to no team, so
 * it never goes, also once the name is right: the person has to know that now. Null: it is not that.
 */
async function wrongWorkspace(io: Io, named: string): Promise<string | null> {
  try {
    const { api } = await io.client({ needWorkspace: false, fetch: bounded });
    const own = (await api.GET('/v1/device')).data?.workspace;
    if (typeof own !== 'string' || own === named) return null;
    return `~/.config/onebrain/device.json names the workspace ${named}, and this machine's key is for ${own}. What a session says until that is put right, and to the end of the turn it is in then, is never sent, also not afterwards: write ${own} there, or connect this machine again.`;
  } catch {
    return null; // the server does not say it now
  }
}

/** Why the sender stopped for good, by the status code that stopped it (capture/sync.ts). */
function stoppedWhy(code: string, inTheWay = false): string {
  if (inTheWay) return IN_THE_WAY;
  if (code === '401') return "the server no longer takes this machine's key. Connect it again.";
  if (code === '403') return "this machine's key may not capture here. Ask an admin.";
  if (code === '404')
    return 'the server no longer knows this workspace. Connect this machine again.';
  return `the server refused it (${code}).`;
}

/** On one line, whatever the folder is called: its name may come with an archive or a repository. */
const inFolder = ({ session, folder }: { session: string; folder: string | null }) =>
  `  - ${oneLine(`${session}${folder ? ` in ${folder}` : ''}`)}`;

/**
 * What this machine captured and does not send, by the team's choice, for want of a place for it, or
 * since nobody can tell whether it may.
 */
function leftOutLines({ automated, automatedBySdk, leftOut, unclear }: CaptureStatus): string[] {
  const lines =
    automated > 0
      ? [
          `Not sent: ${plural(automated, 'automated run', 'automated runs')}. The team sends only sessions that a person drove (an admin can change that in Settings).`,
        ]
      : [];
  // A person may have sat there: theirs are not left out without a word.
  if (automatedBySdk > 0) {
    lines.push(
      `Of these, ${automatedBySdk} ${automatedBySdk === 1 ? 'is a session' : 'are sessions'} another program started through the Agent SDK, for example in the editor Zed: they count as automated.`,
    );
  }
  if (leftOut.length > 0) {
    lines.push(
      `Not sent: ${plural(leftOut.length, 'session', 'sessions')} that may only be private. The key here is a team agent's, which has no private place:`,
      ...leftOut.map(inFolder),
    );
  }
  if (unclear.length > 0) {
    lines.push(
      `Not sent: ${plural(unclear.length, 'session', 'sessions')} that worked in a folder whose .git file names a repository that does not know it. It may be a worktree of one you marked --never:`,
      ...unclear.map(inFolder),
      'To send them: run "git worktree repair <folder>" in the repository the folder belongs to, or delete its .git file if it is no worktree of yours, and then go on in the session. What no mark holds back then goes up, only for you.',
    );
  }
  return lines;
}

/** What became of the sessions of this machine. */
export function captureLines(capture: CaptureStatus): string[] {
  const last = capture.lastSentAt ? `last capture ${minute(capture.lastSentAt)}` : 'no capture yet';
  const waits =
    capture.waiting === 0
      ? 'nothing waits to be sent'
      : `${plural(capture.waiting, 'session waits', 'sessions wait')} to be sent`;
  const skipped =
    capture.skipped > 0
      ? `, ${plural(capture.skipped, 'line', 'lines')} the server refused left out`
      : '';
  return [
    `This machine: ${last}, ${waits}${skipped}.`,
    ...(capture.off ? ['Session capture is off here. To switch it on: onebrain capture on.'] : []),
    ...(capture.stopped !== null
      ? [`Capture stopped: ${stoppedWhy(capture.stopped, capture.inTheWay)}`]
      : []),
    ...leftOutLines(capture),
  ];
}

/**
 * The folders of AI clients here that came after onebrain connect: what is done there is not sent.
 * None of a client the desktop app captures: the hooks step aside for it, so connect changes nothing.
 * None at all while the onebrain-capture script sends them: connect puts no capture hook in until it stops.
 */
function notSetUp({ home, env }: Io): string[] {
  const missing = findFolders(home, env).filter((folder) => {
    const { client, ownsHooks } = folder;
    const { hooks } = filesOf(home, folder);
    try {
      statSync(hooks, { throwIfNoEntry: false }); // throws in a closed folder, where existsSync says no
      // A file that folders share has the hook of one client alone, which may be another's.
      const whose = ownsHooks ? [client] : Object.keys(clients);
      if (whose.some((one) => hasCaptureHook(hooks, one))) return false;
      return !desktopCaptures(home, client, processStart);
    } catch {
      return false; // it may not be read, so nobody can tell
    }
  });
  if (missing.length === 0 || scriptAtWork() !== null) return [];
  return missing.map(({ dir }) => tilde(home, dir));
}

function machineLines(machines: Machine[], thisOne: string | null): string[] {
  const team = new Set(machines.map((one) => one.person)).size > 1;
  const names = Math.max(...machines.map((one) => one.name.length));
  const people = Math.max(...machines.map((one) => (one.person ?? 'someone who left').length));
  const lines = machines.map((one) => {
    const person = team ? `${(one.person ?? 'someone who left').padEnd(people)}  ` : '';
    const used = one.lastSeenAt ? minute(one.lastSeenAt) : 'never';
    const marks = [one.isNew ? 'new' : '', one.id === thisOne ? '(this one)' : ''].filter(Boolean);
    const tail = marks.length > 0 ? `  ${marks.join('  ')}` : '';
    return `  ${one.name.padEnd(names)}  ${person}joined ${day(one.joinedAt)}, last used ${used}${tail}`;
  });
  const header = team ? 'Machines:' : 'Your machines:';
  if (!machines.some((one) => one.isNew)) return [header, ...lines];
  const end = team
    ? 'A machine nobody knows acts for its person: revoke its key in Agents and keys on the admin page, or run onebrain disconnect on that machine.'
    : 'A machine you do not know acts for you: ask an admin to revoke its key in Agents and keys, or run onebrain disconnect on that machine.';
  return [header, ...lines, '', `New: joined in the last 14 days. ${end}`];
}

export default {
  name: 'status',
  describe: `Show whether One Brain works here: what this machine is connected to, its last capture and what waits to be sent, what on the server needs a person, and the machines that act for you, new ones marked. Exit 0 when all is fine, 1 when something needs a person, or when the key may not read and nobody can tell.\n\n${USAGE}`,
  run: async (args, io) => {
    let json = false;
    try {
      json = parseArgs({ args, options: { json: { type: 'boolean' } } }).values.json === true;
    } catch {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const capture = captureStatus(io.home, targetOf(io));
    const device = readDevice(io.home);
    // Empty when nothing names a server; the client below says it, and that one that is named is none.
    const { url } = chosenSignIn(io);
    const keyed =
      device !== null &&
      !io.env.ONEBRAIN_API_KEY &&
      !io.env.ONEBRAIN_TOKEN &&
      sameServer(device.url, url);

    let workspace: string | null = null;
    let server: Status | null = null;
    let failure: string | null = null;
    let refused = false;
    /** The server took the key, in this workspace, and does not tell it how the server is. */
    let mayNotRead = false;
    let signedOut = '';
    try {
      const client = await io.client({ fetch: bounded });
      workspace = client.workspace;
      server = await getStatus(client.api, client.workspace);
    } catch (error) {
      // The command was called wrong, such as with another workspace's --workspace: its own exit 2.
      if (error instanceof CliError && error.exitCode === 2) throw error;
      mayNotRead =
        workspace !== null && error instanceof ApiError && error.code === 'insufficient_scope';
      if (error instanceof SignedOut) signedOut = error.message;
      else if (!mayNotRead) {
        const isRefused =
          keyed && error instanceof ApiError && error.status === 404 && isOwn(404, { error });
        const wrong = isRefused ? await wrongWorkspace(io, device.workspace) : null;
        failure = oneLine(wrong ?? whyNot(error, keyed));
      }
      // Its word on the key now, or the last one the sender met: connect may need a new link then.
      refused =
        (error instanceof ApiError && error.status === 401 && isOwn(401, { error })) ||
        refusalOf(io)?.own === true;
    }
    const missing = keyed && !capture.off && !refused ? notSetUp(io) : [];
    const name = (keyed && server?.machines.find((one) => one.id === device.agentId)?.name) || null;
    // Connected is what the server said just now, not what this machine has saved.
    const connected =
      workspace === null || (server === null && !mayNotRead)
        ? null
        : { url, workspace, machine: keyed ? name : null, key: keyed };
    const ok = connected !== null && capture.stopped === null && server?.ok === true;

    if (json) {
      const notConnected = failure === null ? {} : { notConnected: { url, why: failure } };
      const notShown = mayNotRead ? { serverNotShown: NEEDS_READ } : {};
      const captured = missing.length === 0 ? capture : { ...capture, notSetUp: missing };
      io.stdout(
        `${printedJson({ ok, connected, ...notConnected, capture: captured, server, ...notShown })}\n`,
      );
      return ok ? 0 : 1;
    }
    const lines: string[] = [];
    if (failure !== null) lines.push(`Not connected to ${url}: ${failure}`);
    else if (connected === null) lines.push(signedOut);
    else if (keyed) {
      lines.push(
        `Connected to ${url} as ${name ?? 'this machine'} (workspace ${connected.workspace}).`,
      );
    } else {
      lines.push(
        `Signed in to ${url} (workspace ${connected.workspace}), but this machine has no key of its own.`,
      );
    }
    lines.push(...captureLines(capture));
    if (missing.length > 0) {
      const whose = missing.length === 1 ? 'Its' : 'Their';
      lines.push(
        oneLine(
          `Not set up here: ${missing.join(', ')}. ${whose} sessions are not sent. Run onebrain connect: it needs no new link.`,
        ),
      );
    }
    const why = whyPrivate(io.cwd, io.home);
    if (why && why.mark !== 'private') {
      lines.push(oneLine(refusal(why, 'In this folder the hooks ask One Brain nothing')));
    }
    if (mayNotRead) lines.push(NEEDS_READ);
    if (server?.ok) lines.push('The server: all is fine.');
    else if (server) {
      lines.push(
        'The server needs a person:',
        ...server.problems.map((one) => `  - ${oneLine(one)}`),
      );
    }
    if (server) {
      lines.push(
        '',
        ...(server.machines.length > 0
          ? machineLines(server.machines, keyed ? device.agentId : null)
          : ['Your machines: none.']),
      );
    }
    io.stdout(`${lines.join('\n')}\n`);
    return ok ? 0 : 1;
  },
} satisfies Command;
