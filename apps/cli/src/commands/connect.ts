import { rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { hasGitBash } from '../agents/claude-code.ts';
import { hasMessageHooks, removeMessageHooks } from '../agents/files.ts';
import { filesOf, findFolders, type HarnessFolder } from '../agents/folders.ts';
import { type ClientName, clients, type Env } from '../agents/index.ts';
import { hasLedger, undoAll, useLedger } from '../agents/ledger.ts';
import { begin, goOnAs, goOver, keepOlder, keptNow, namesOf } from '../capture/connection.ts';
import { scriptKeptPrivate } from '../capture/from-script.ts';
import { realOf } from '../capture/private.ts';
import { saveStopped } from '../capture/refusal.ts';
import { type Lock, readSessions, waitingOf } from '../capture/state.ts';
import { STOP_MS, stopSenders } from '../capture/stop.ts';
import { isOff } from '../capture/switch.ts';
import { connectionOfKey, targetOf } from '../capture/target.ts';
import { askWho, personOf, savedLogin, settle } from '../capture/whose.ts';
import {
  connect as apiClient,
  CliError,
  type Command,
  getClient,
  type Io,
  sameServer,
  within,
} from '../client.ts';
import { ensureConfigDir, installDir } from '../config.ts';
import { captureOn, isHooked } from '../connect/capture-alone.ts';
import { installCli, isTemporary, versionIn } from '../connect/install.ts';
import { explain, type GotKey, getKey, parseLink, revokeKey } from '../connect/key.ts';
import { type BroughtIn, bringIn, MEMORIES_LIMIT_MS } from '../connect/memories.ts';
import {
  count,
  few,
  KEEP_TO_YOURSELF,
  markLeftOut,
  NAMED,
  NO_FOLDER,
  saidLeftOut,
  saidWaiting,
  scriptAtWork,
  sharing,
  type TakenOver,
  takeOver,
  tilde,
} from '../connect/takeover.ts';
import { readUpkeep, saveUpkeep } from '../connect/update.ts';
import { withLockSync } from '../credentials.ts';
import { clearDevice, type Device, readDevice, saveDevice } from '../device.ts';
import { forgetMail, makeMail } from '../messages/mail.ts';
import { contextHooks, hookCommand, PRIVATE, SHARED } from './init.ts';

const USAGE =
  'Usage: onebrain connect [<link>] [--share-captures | --no-share-captures] [--no-update]';

/** How long connect waits to hear whether the workspace has messages on. */
const MESSAGES_LIMIT_MS = 10_000;

/** A step that takes back what an earlier one did. It answers what it could not take back. */
type Back = () => string[] | Promise<string[]>;

/** What has to be known of a harness for the report. `folders`: those that were set up whole. */
type Harness = { name: ClientName; folders: number; memories: BroughtIn | string };

const withoutKeys = (env: Io['env']) => ({
  ...env,
  ONEBRAIN_API_KEY: undefined,
  ONEBRAIN_TOKEN: undefined,
});

/** This machine's previous sign-in: its own key, else the saved login (environment ones stay). */
const signInBefore = (io: Io): Io => {
  const { home } = io;
  if (!readDevice(home)) return savedLogin(io);
  return {
    ...io,
    env: {},
    workspace: null,
    client: (given) => getClient({ ...given, env: {}, home }),
  };
};

/** How often a server is asked whose a key is, before what waits to be sent is given up. */
const TRIES = 3;

/** Whose the new key is, or undefined when the server does not say. */
async function askWhose({ url, key, agentId }: Device): Promise<string | undefined> {
  const me = await askWho(async (given) => ({ api: apiClient(url, key, given?.fetch) }), TRIES);
  return me ? personOf(me, agentId) : undefined;
}

/** Saves the key; returns the one it replaces, read at that moment as another connect may save. */
function saveKey(home: string, device: Device): Device | null {
  const busy = () => new CliError('Another onebrain connect is at work. Try again in a moment.');
  return withLockSync(join(ensureConfigDir(home), 'device.lock'), busy, () => {
    const old = readDevice(home);
    saveDevice(home, device);
    return old;
  });
}

/** How long connect waits to hear where shared sessions go. */
const FOLDER_MS = 5_000;

/** The folder this person's shared sessions go to, null for none, undefined with no answer. */
const sessionsFolder = ({ url, key, workspace }: Device) =>
  within(FOLDER_MS, async (fetch) => {
    const params = { path: { workspace } };
    const { data } = await apiClient(url, key, fetch, { retryBusy: false }).GET(
      '/v1/workspaces/{workspace}/capture/config',
      { params },
    );
    return data?.captureFolder;
  }).catch(() => undefined);

/** Whether this person may have marked folders private elsewhere. */
const isPrivateElsewhere = ({ url, key, workspace, agentId }: Device, old: Device | null) =>
  within(FOLDER_MS, async (fetch) => {
    const api = apiClient(url, key, fetch, { retryBusy: false });
    const path = { workspace };
    const status = await api.GET('/v1/workspaces/{workspace}/status', { params: { path } });
    const { machines = [] } = status.data ?? {};
    if (!machines.some(({ id }) => id !== agentId && id !== old?.agentId)) return false;
    const query = { kind: 'session', limit: 200 } as const;
    const { data } = await api.GET('/v1/workspaces/{workspace}/sources', {
      params: { path, query },
    });
    return data?.data.some(({ visibility }) => visibility === 'private') ?? false;
  }).catch(() => false);

/** Why Claude Code cannot run the message hooks here (they need sh), or null. */
export function gitBashNote(
  hooked: HarnessFolder[],
  env: Env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const needed = platform === 'win32' && hooked.some(({ client }) => client === 'claude-code');
  return needed && !hasGitBash(env)
    ? 'Agents on this machine get no messages from each other: Claude Code needs Git for Windows for that. Install it, then run onebrain connect again.'
    : null;
}

async function setUp(
  io: Io,
  { device: given, fresh, down, refused }: GotKey,
  flags: { share: boolean | undefined; update: boolean | undefined; platform: NodeJS.Platform },
  back: Back[],
  /** The locks of the senders, until this is done. */
  held: Map<string, Lock>,
): Promise<string> {
  const { home } = io;
  // One that runs may be of an older version, which knows no beginning. A hook starts the next one.
  const running = await stopSenders(home, held, STOP_MS);
  let old = readDevice(home);
  let device = given;
  if (fresh) {
    back.push(async () =>
      (await revokeKey(device))
        ? []
        : ['Its key stays valid until an admin revokes it, in Agents and keys on the admin page.'],
    );
  }
  // Before the key is saved: hooks that are here already go by it from then on.
  const leftOut = markLeftOut(home);
  // The marks stay: what holds a folder back is never taken off by itself.
  if (fresh && leftOut.dirs.length > 0) back.push(() => [saidLeftOut(home, leftOut.dirs)]);
  const off = leftOut.off ?? scriptAtWork();
  // What an older version captured for the environment's own key goes on, beside this one.
  if (io.env.ONEBRAIN_API_KEY || io.env.ONEBRAIN_TOKEN) keepOlder(home, io.env, targetOf(io));
  const last = signInBefore(io);
  // A server that does not answer is not asked again.
  const isKnown = down === undefined && (await settle(last, TRIES));
  const before = targetOf(last);
  if (fresh) {
    device = { ...given, person: await askWhose(given) };
    const waits = waitingOf(home, readSessions(home)).filter(({ target }) => target === before.id);
    const isSame = namesOf(home, before).includes(connectionOfKey(device));
    if (!refused && !isSame && !(isKnown && device.person) && waits.length > 0) {
      io.stderr(
        `Nobody could say whether this machine's new key is of the same person as its last sign-in: what ${count(waits.length, 'session')} still had to send stays on this machine.\n`,
      );
    }
    const putBack = keptNow(home);
    back.push(() => {
      putBack();
      return [];
    });
    // A refusal that was over by now says nothing any more.
    if (old && !refused) saveStopped(home, before.id, null);
  }
  const next = { connection: connectionOfKey(device) };
  /** Whether what was captured with the sign-in before goes on with this one. */
  const { goesOn, damaged } = goOver({ home, env: io.env }, before, next, refused === true);
  if (fresh) {
    const replaced = saveKey(home, device);
    old = replaced;
    back.push(() => {
      if (readDevice(home)?.key !== device.key) return []; // another connect saved its own since
      if (replaced) saveDevice(home, replaced);
      else clearDevice(home);
      return [];
    });
  }

  const target = targetOf({ env: {}, home });
  // The server took the key just now: a refusal from before says nothing any more.
  if (!fresh && down === undefined) saveStopped(home, target.id, null);
  running.push(...(await stopSenders(home, held, STOP_MS, target))); // a hook may have started it just now
  const begun = off === null ? begin(home, io.env, target) : null;

  // What worked before this run stays when it fails: only a first connect is taken back whole. A
  // set-up by an environment key has its record and hooks, and no key of the machine's own.
  const first = !(hasLedger(home) && (old || isHooked(io)));
  if (first && versionIn(installDir(home)) === null) {
    back.push(() => {
      rmSync(installDir(home), { recursive: true, force: true });
      return [];
    });
  }
  const { node, cli } = installCli(home);
  if (first) {
    back.push(() =>
      undoAll(home)
        .filter(({ result }) => result === 'failed')
        .map(({ path, reason }) => `${path} could not be put back: ${reason}.`),
    );
  }
  const wrote = new Set<string>();
  useLedger(home, (path) => wrote.add(path));

  const folders = findFolders(home, io.env);
  const hooked = folders.filter((folder) => folder.ownsHooks);
  /** Why a settings file could not be changed, by its real path: many folders may share it. */
  const problems = new Map<string, string>();
  const fileOf = (folder: HarnessFolder, what: 'hooks' | 'server') => {
    const path = filesOf(home, folder)[what];
    return realOf(path) ?? path;
  };
  const why = (error: unknown) => {
    const said = explain(error).replaceAll(home + sep, `~${sep}`);
    return said.includes('onebrain connect')
      ? said
      : `${said} Mend that, then run onebrain connect again.`;
  };
  let done = 0;
  /** One file that cannot be changed is named, and stops nothing else. */
  const each = (
    list: HarnessFolder[],
    what: 'hooks' | 'server',
    step: (folder: HarnessFolder) => void,
  ) => {
    for (const folder of list) {
      try {
        step(folder);
        done += 1;
      } catch (error) {
        const { syscall } = error as NodeJS.ErrnoException;
        if (!(error instanceof CliError) && !syscall) throw error;
        problems.set(fileOf(folder, what), why(error));
      }
    }
  };
  const run = (client: ClientName, words: string) =>
    hookCommand(client, words, flags.platform, node, cli);
  // Before anything is written.
  const share = sharing(home, hooked, flags.share, leftOut.off === null && scriptKeptPrivate(home));

  each(folders, 'server', ({ client, env }) => {
    const instead = `${device.url}/mcp`;
    const server = { name: 'onebrain' as const, command: node, args: [cli, 'mcp'], instead };
    clients[client].registerStdioMcp(home, server, env);
  });
  const api = apiClient(device.url, device.key, undefined, { retryBusy: false });
  /** Whether the workspace has messages on. Undefined: nobody says so now. */
  const messages =
    down === undefined
      ? await api
          .GET('/v1/workspaces/{workspace}', {
            params: { path: { workspace: device.workspace } },
            signal: AbortSignal.timeout(MESSAGES_LIMIT_MS),
          })
          .then(
            ({ data }) => data?.agentMessages,
            () => undefined,
          )
      : undefined;
  // Then it is as it was here: where a client has the hooks, all its folders get them.
  const had = new Set(
    hooked
      .filter((folder) => hasMessageHooks(filesOf(home, folder).hooks, folder.client))
      .map(({ client }) => client),
  );
  const areOn = (client: ClientName) => messages ?? had.has(client);
  const noBash = areOn('claude-code') ? gitBashNote(hooked, io.env, flags.platform) : null;
  each(hooked, 'hooks', (folder) => {
    const { client, env } = folder;
    const hooks = contextHooks(client, flags.platform, node, cli);
    clients[client].installContextHooks(home, hooks, env);
    // Those of an earlier connect go where they are for nothing, or cannot run: each would fail after
    // every tool call.
    const runs = areOn(client) && !(client === 'claude-code' && noBash !== null);
    if (runs && clients[client].installMessageHooks(home, node, cli, env)) makeMail(home, client);
    else removeMessageHooks(filesOf(home, folder).hooks, client);
  });
  if (messages === false) forgetMail({ env: withoutKeys(io.env), home });
  if (folders.length > 0 && done === 0) {
    throw new CliError(
      `No AI client could be set up. ${firstOf([...problems.values()]).join(' ')}`,
    );
  }

  const names = [...new Set(folders.map(({ client }) => client))];
  /** The folders where a settings file could not be changed. */
  const broken = () =>
    folders
      .filter(
        (folder) => problems.has(fileOf(folder, 'server')) || problems.has(fileOf(folder, 'hooks')),
      )
      .map(({ dir }) => dir);
  const known = readUpkeep(home);
  const update = flags.update ?? known?.update ?? true;
  /** Dated now, so that a sender does not bring them in beside this run. */
  const keepUp = (pending: ClientName[]) => {
    if (leftOut.off === null) {
      const memoriesAt = new Date().toISOString();
      saveUpkeep(home, { ...known, update, pending, keepOn: broken(), memoriesAt });
    } else if (known) saveUpkeep(home, { ...known, update });
  };
  keepUp(names);

  // The takeover comes after all that may fail, as it cannot be taken back, and before the hooks:
  // a session a hook notes first counts as new and would go up whole.
  const { url, workspace } = device;
  const script: TakenOver =
    off === null ? takeOver(home, { env: io.env, target, url, workspace }) : { off };
  // The hooks go in all the same: the person's own word, that nothing is sent, holds over them.
  const isSwitchedOff = isOff(home);
  /** Whether the sessions of each folder whose capture hook went in go to the team. */
  const captures: boolean[] = [];
  if (script.off === null) {
    each(hooked, 'hooks', (folder) => {
      const shared = share.get(folder) ?? false;
      const words = `init hook ${folder.client} ${shared ? SHARED : PRIVATE}`;
      clients[folder.client].installCaptureHooks(home, run(folder.client, words), folder.env);
      captures.push(shared);
    });
  }

  const to = { api, workspace: device.workspace, server: device.url };
  const until = Date.now() + MEMORIES_LIMIT_MS;
  const keepOn = new Set(broken());
  const harnesses: Harness[] = [];
  const stillOn: string[] = [];
  for (const name of names) {
    const own = folders.filter(({ client, dir }) => client === name && !keepOn.has(dir));
    // A server that does not answer is not waited for again.
    const limitMs = down === undefined ? Math.max(0, until - Date.now()) : 0;
    const memories =
      leftOut.off === null
        ? await bringIn(to, name, folders, home, { limitMs, keepOn }).catch(explain)
        : 'nobody can tell now which folders the onebrain-capture script was told to leave out.';
    harnesses.push({ name, folders: own.length, memories });
    if (typeof memories === 'string') continue;
    for (const one of memories.leftOn) {
      const which = `${clients[name].label}'s own memory is still on in ${tilde(home, one.dir)}`;
      stillOn.push(`${which}: ${why(new CliError(one.why))}`);
    }
  }
  const pending = harnesses
    .filter(({ memories: m }) => typeof m === 'string' || m.failed + m.waiting > 0)
    .map(({ name }) => name);
  keepUp(pending);
  // Last, as nothing may fail after it.
  begun?.resume();
  if (goesOn) goOnAs(home, before, target);

  const todo = firstOf([...problems.values(), ...stillOn]);
  if (down !== undefined) {
    todo.unshift(
      `${down} This machine stays connected, but its key could not be checked: run onebrain connect again later.`,
    );
  }
  if (script.off !== null) {
    todo.push(`Sessions are not captured yet. ${script.off} Then run onebrain connect again.`);
  }
  if (isSwitchedOff) {
    todo.push('Session capture stays off here, as you switched it off: onebrain capture on.');
  }
  const trust = folders
    .filter((folder) => folder.client === 'codex' && wrote.has(fileOf(folder, 'hooks')))
    .map(({ dir }) => tilde(home, dir));
  if (trust.length > 0) {
    todo.push(`Codex: open /hooks once and trust the new hooks (${few(trust)}).`);
  }
  if (noBash !== null) todo.push(noBash);
  if (wrote.size > 0) todo.push('Restart the AI sessions that are open now: they run without it.');
  const set = ['ONEBRAIN_API_KEY', 'ONEBRAIN_TOKEN', 'ONEBRAIN_URL'].filter((name) => {
    const value = io.env[name];
    return value && !(name === 'ONEBRAIN_URL' && sameServer(value, device.url));
  });
  if (set.length > 0) {
    const [is, goes, it, itIs] =
      set.length === 1 ? ['is', 'goes', 'it', 'it is'] : ['are', 'go', 'them', 'they are'];
    todo.push(
      `${set.join(' and ')} ${is} set here and ${goes} before this machine's own key: take ${it} out where ${itIs} set.`,
    );
  }
  if (isTemporary(node)) {
    todo.push(
      `Node runs from a temporary folder (${node}): when that goes, One Brain stops here. Install Node for good, then run onebrain connect again.`,
    );
  }
  for (const one of new Set(running))
    todo.push(`${one}: end it, as it may be of an older version.`);
  for (const path of [...damaged, ...(begun?.damaged ?? [])]) {
    todo.push(`${tilde(home, path)} was damaged and is set aside: what waited is not sent.`);
  }
  if (fresh && old && !old.own) {
    todo.push(
      'The key that was here before was not made for this machine, and other machines may use it: it stays valid until an admin revokes it, in Agents and keys on the admin page.',
    );
  } else if (fresh && old && !(await revokeKey(old))) {
    todo.push("This machine's earlier key is still valid: an admin can revoke it.");
  }
  const sent = isSwitchedOff ? [] : captures;
  // A server that did not answer before is not asked again.
  const isShared = sent.includes(true) && down === undefined;
  const folder = isShared ? await sessionsFolder(device) : undefined;
  return report(io, device, {
    harnesses,
    leftOut: leftOut.dirs,
    waiting: saidWaiting(begun, script),
    captures: sent,
    folder,
    another: fresh && Boolean(folder) && (await isPrivateElsewhere(device, old)),
    todo,
  });
}

/** At most a few of the things that went wrong, each with what mends it, and how many more there are. */
const firstOf = (problems: string[]) =>
  problems.length > NAMED
    ? [
        ...problems.slice(0, NAMED),
        `${count(problems.length - NAMED, 'more settings file')} could not be changed either: mend these, and onebrain connect names the next.`,
      ]
    : problems;

/** `later`: a sender brings in the rest of the memories (connect/update.ts). */
function harnessLine(home: string, { name, folders, memories: m }: Harness, later: boolean) {
  const said = [folders > 0 ? count(folders, 'folder') : 'not set up'];
  const notes: string[] = [];
  if (name === 'cursor') {
    // It keeps none that anyone could read.
  } else if (typeof m === 'string') notes.push(`Its memories did not come in: ${m}`);
  else {
    const wait = m.waiting + m.failed;
    if (m.imported > 0) said.push(`${count(m.imported, 'memory', 'memories')} brought in`);
    if (m.already > 0) said.push(`${m.already} in One Brain already`);
    if (m.off) said.push('its own memory is off');
    else if (folders === 0) said.push('its own memory stays on');
    const again = 'when you run onebrain connect again';
    if (wait > 0) {
      notes.push(
        `${count(wait, 'more memory comes', 'more memories come')} in ${later ? `by ${wait === 1 ? 'itself' : 'themselves'} while you work` : again}, and its own memory stays on until then.`,
      );
    } else if (name === 'gemini') {
      notes.push(
        `Its own memory cannot be switched off: what is new there comes in ${later ? 'once a day' : again}.`,
      );
    }
    const named = (files: string[]) => few([...new Set(files)].map((path) => tilde(home, path)));
    if (m.files.refused.length > 0) {
      notes.push(`The server did not take ${named(m.files.refused)}.`);
    }
    // Both are still in its own files.
    if (m.leftOut > 0) {
      notes.push(
        `${m.leftOut} left out, as guesses or notes on a task: ${named(m.files.leftOut)}.`,
      );
    }
    if (m.held > 0) {
      notes.push(`${m.held} left out, as about a folder marked --never: ${named(m.files.held)}.`);
    }
  }
  return [`  ${clients[name].label}: ${said.join(', ')}.`, ...notes].join(' ');
}

function report(
  { home }: Io,
  device: Device,
  found: {
    harnesses: Harness[];
    leftOut: string[];
    /** What becomes of the sessions that are here already. */
    waiting: string[];
    captures: boolean[];
    folder: string | null | undefined;
    another: boolean;
    todo: string[];
  },
): string {
  const lines = [`This machine is connected to ${device.url} (workspace ${device.workspace}).`, ''];
  const later = found.captures.length > 0;
  lines.push(...found.harnesses.map((harness) => harnessLine(home, harness, later)));
  if (found.harnesses.length === 0) {
    lines.push(
      '  No AI client is here yet. Install Claude Code, Codex, Cursor or Gemini CLI, then run onebrain connect again.',
    );
  }
  lines.push('');
  const { captures } = found;
  if (found.folder) {
    lines.push(
      `What your sessions teach is shared with your team from now on. ${KEEP_TO_YOURSELF}`,
    );
  } else if (found.folder === null) lines.push(NO_FOLDER);
  // No answer: whether they are shared today is not known here, and no other command says it.
  else if (captures.includes(true)) lines.push(KEEP_TO_YOURSELF);
  if (captures.includes(false)) {
    const which = captures.includes(true)
      ? 'In the folders that were private before, sessions'
      : 'Sessions';
    lines.push(
      `${which} stay private to you, as they were. To share them with your team: onebrain connect --share-captures`,
    );
  }
  lines.push(...found.waiting);
  if (found.another) {
    lines.push(
      'Folders you marked private on another computer are not private here yet. Run onebrain private in them.',
    );
  }
  if (found.leftOut.length > 0) lines.push(saidLeftOut(home, found.leftOut));
  if (found.todo.length > 0) {
    lines.push('', 'Left for you:', ...found.todo.map((one) => `  - ${one}`));
  }
  lines.push(
    '',
    'To undo all of it: onebrain disconnect. Where onebrain is not installed, npx @useonebrain/cli takes its place.',
  );
  return `${lines.join('\n')}\n`;
}

export default {
  name: 'connect',
  describe: `Connect this machine to One Brain, once: every AI client on it gets your team's memory\n\n${USAGE}

With the link an admin gave you, https://<your server>/join#<secret>. Without one it signs you in
with your browser, where the server offers that (ONEBRAIN_URL names your own server, --workspace
one of several workspaces). Where ONEBRAIN_API_KEY is set and the machine has no key of its own, it
goes by that key, with no browser: the One Brain tools, the brief, the recall and the capture of
sessions, but no key of the machine's own, no messages, no memories brought in and no daily update.
To sign in as a person there, in the browser, unset the variable first.

It gives this machine a key of its own, and sets up every config folder of Claude Code, Codex,
Cursor and Gemini CLI: the One Brain tools, the brief at the start of a session, what is known
about each prompt, the capture of sessions and, where your workspace has them on, the messages
agents send each other. It brings in the memories they kept and switches their own memory off.
Run it again at any time to repair it: no new link is needed.

Sessions are shared with your team, unless this machine kept them private before or you pass
--no-share-captures. It updates itself once a day; --no-update turns that off, --update on again.
onebrain disconnect puts everything back.`,
  /** `platform` is the one to set up for: a test names another than its own. */
  run: async (
    args,
    io,
    { platform = process.platform }: { platform?: NodeJS.Platform | undefined } = {},
  ) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      allowNegative: true,
      options: { 'share-captures': { type: 'boolean' }, update: { type: 'boolean' } },
    });
    if (positionals.length > 1) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const [link] = positionals;
    if (link !== undefined && io.workspace) {
      throw new CliError('--workspace does not go with a link: a link is for one workspace.', 2);
    }
    // A key that is here already, as a team agent's: no link and no browser for it.
    if (link === undefined && io.env.ONEBRAIN_API_KEY && !readDevice(io.home)) {
      return captureOn(io, values['share-captures'], true, values.update);
    }
    const keyFrom = async () => getKey(io, link === undefined ? null : parseLink(link));
    const got = await keyFrom().catch((error: unknown) => {
      const code = error instanceof CliError ? error.exitCode : 1;
      const now = readDevice(io.home)
        ? 'Nothing was changed: this machine keeps the connection it had.'
        : 'Not connected, and nothing was changed.';
      throw new CliError(`${now} ${explain(error)}`, code);
    });
    const back: Back[] = [];
    const held = new Map<string, Lock>();
    try {
      const flags = { share: values['share-captures'], update: values.update, platform };
      io.stdout(await setUp(io, got, flags, back, held));
      return 0;
    } catch (error) {
      const why = explain(error);
      const code = error instanceof CliError ? error.exitCode : 1;
      if (back.length === 0) {
        throw new CliError(
          `This machine stays connected, but not all of it could be set up again. ${why} Then run onebrain connect again.`,
          code,
        );
      }
      const left: string[] = [];
      for (const step of back.reverse()) {
        try {
          left.push(...(await step()));
        } catch (failure) {
          left.push(explain(failure));
        }
      }
      const next =
        got.fresh && link
          ? 'The link is used up: ask for a new one, then run onebrain connect with it.'
          : 'Then run onebrain connect again.';
      throw new CliError(
        `This machine could not be connected. ${why}\n${['What was changed is put back.', ...left, next].join('\n')}`,
        code,
      );
    } finally {
      for (const lock of held.values()) lock.release();
    }
  },
} satisfies Command;
