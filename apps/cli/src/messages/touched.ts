import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { whyPrivate } from '../capture/private.ts';
import { ApiError, type OneBrainClient, unwrap } from '../client.ts';
import { gitParts, repositoryOf, sessionBranch, sharedGit } from '../repo.ts';
import { findRepoRoot } from '../repo-root.ts';
import { TOUCHED } from './hooks.ts';
import { readCard, writeWhole } from './mail.ts';

/** The longest path and the longest branch the server takes. */
const PATH_MOST = 1_024;
const BRANCH_MOST = 300;
/** How many lines one look reads, at about a millisecond each: `onebrain mcp` serves its tools too. */
const LINES = 200;
/** A file that changes again is told again once its last report is this old. */
const AGAIN_MS = 60 * 60_000;
/** What git may take: this long, and this much memory of its own, in kilobytes. */
export const GIT_MS = 10_000;
const GIT_KB = 256 * 1024;
/** The longest answer of git that is held in memory, in bytes. */
const GIT_MOST = 16 * 1024 * 1024;
/**
 * The longest answer that git writes into a file (`into`), in bytes: the list of a commit's files,
 * which is 12.5 MB for 100,000 files with names of 70 bytes. It was held to GIT_MOST while it was in
 * memory, and over that no file a command changed was told, with no word of it (DEV-37803). A file
 * costs the disk and git's time alone, and each look one `lstat` for each name in it.
 */
export const INTO_MOST = 64 * 1024 * 1024;
/**
 * After how many times in a row that git could not say, a folder is given up for the session: the
 * root of a repository, or one folder in it.
 */
const GIVE_UP = 3;
/** The folder in a session's own where git finds an empty repository (gitIn). */
const OWN_GIT = 'git';
/** The largest ignore file that git is given to read. */
const IGNORE_MOST = 1024 * 1024;

/** The most files one report names: what the server takes (TouchAgentFileBody). */
const FILES_MOST = 1_000;
/** The header in which the server says how many files of a report it noted. */
const NOTED = 'files-noted';

/** A change to tell: whose, '' for the session itself, which file, and on which branch. */
type Change = { by: string; repo: string; owner?: string; path: string; branch?: string };
/**
 * One that waits, with the root of its repository, and the line of the hook that says it. `ran`:
 * the command that changed it together with other files (ran.ts), which are told in one report.
 */
type Found = { change: Change; root: string; line: string; ran?: string };

/**
 * The files the agents of a session changed, as the hook wrote them down (DEV-33774). The server
 * hears of each once for each agent, again when it changes more than an hour later or on another
 * branch, and tells it when another agent changed the same one. Those that one command changed go
 * in one report, so that an agent that changed them too gets one notice and not one for each.
 *
 * What the hook wrote stays on the disk, in `touched.read`, until all of it is told. `touched.seen`
 * says how far this is: how many of its lines were looked at, and which of those still wait. A new
 * process goes on from there. So what was told, or is not to be told, is not decided anew by a
 * session that can be another kind of one by then: private, say.
 *
 * Git is asked only in the repository the session was started in, and in its worktrees: which files
 * it ignores there, as nobody else has those. Any other folder can be one that somebody sent, and
 * three rounds of closing ways into git found a fourth each time (DEV-33603). So there git does
 * not run at all: which repository a file belongs to and on which branch stands in two small files
 * (repo.ts), and the file is told. What is lost: a file that git ignores there is told like any
 * other. The server gets its path, keeps a keyed hash of it, and tells an agent that changed the
 * same path in the same repository: a notice about `.env` or a build's output that means little,
 * and no text of either. A session that works in a worktree of its own repository loses nothing.
 * A repository in which git could not say three times, as it ran out of its time or its memory, is
 * given up for the session: its files count as ignored from then on. Those of the others go out
 * all the while.
 */
export function changedFiles(options: {
  dir: () => string;
  home: string;
  cwd: string;
  /** Whether the server knows the session as a private one. */
  isPrivate: () => boolean;
  /** What git may take, in milliseconds. Tests make it shorter. */
  gitMs?: number;
}): {
  /** Whether something waits to be told. Reads some of what the hook wrote since the last time. */
  waiting: () => boolean;
  /**
   * Tells the server about up to 20 of them, those git ignores left out. `signIn` runs only when
   * there is one. Throws when the server cannot be reached: they wait on.
   */
  send: (
    signIn: () => Promise<{ api: OneBrainClient; workspace: string }>,
    session: string,
  ) => Promise<void>;
  /** Tells each file again when it changes: the server counted the session as gone meanwhile. */
  forget: () => void;
} {
  const { dir, home, cwd, isPrivate, gitMs = GIT_MS } = options;
  const markOf = (path: string) => whyPrivate(path, home)?.mark;
  const found = new Map<string, Found>();
  const wait = new Map<string, Found>();
  /** What was told, or is not to be, and when. */
  const told = new Map<string, { at: number; branch: string | undefined }>();
  /** How many lines of `touched.read` are known. */
  let known = 0;
  /** What `touched.seen` says. null before the first look. */
  let seen: string | null = null;
  /** The command whose lines are not all read yet: its files wait for the rest. */
  let open: string | undefined;
  /** The server is one from before `also`: each file goes in a report of its own. */
  let alone = false;
  const seenFile = () => `${join(dir(), TOUCHED)}.seen`;
  /** The git folder of the repository this session was started in. Undefined before the first look. */
  let own: string | null | undefined;
  /** Whether git is asked in a repository. */
  const asked = new Map<string, boolean>();
  /** How often in a row git could not say in a place: a repository and one folder of its root. */
  const failed = new Map<string, number>();
  function isOwn(root: string): boolean {
    if (own === undefined) own = sharedGit(findRepoRoot(cwd) ?? cwd);
    if (!asked.has(root)) asked.set(root, own !== null && sharedGit(root) === own);
    return asked.get(root) as boolean;
  }

  /** Goes on where the process before this one was. */
  function goOn(): void {
    seen = '';
    try {
      seen = readFileSync(seenFile(), 'utf8');
      const before = JSON.parse(seen) as { known: number; left: string[] };
      for (const line of before.left) note(line);
      known = before.known;
    } catch {} // there is none
  }

  function keepSeen(): void {
    const left = [...found.values(), ...wait.values()].map(({ line }) => line);
    const now = JSON.stringify({ known, left });
    if (now === seen) return;
    try {
      writeWhole(dir(), basename(seenFile()), now);
      seen = now;
    } catch {} // the disk is full, or the folder is gone: it is told twice then
  }

  /** The repository of a file and its path in there, or null: nobody else has it, or nobody may know. */
  function inRepo(file: string): { root: string; change: Omit<Change, 'by'> } | null {
    // Its own folder decides: an agent works in a second worktree too, or in another repository.
    // The real one, as git refuses a path that leads through a link.
    const folder = isAbsolute(file) ? realFolder(file) : null;
    const root = folder && findRepoRoot(folder);
    const repo = root && repositoryOf(folder);
    if (!folder || !root || !repo) return null;
    // By the file itself: a link can lead into a folder that is marked.
    const [mark, own] = [markOf(file), markOf(cwd)];
    if ([mark, own].some((one) => one === 'never' || one === 'unreadable')) return null;
    // Told only from a private session, whose notices stay with its person.
    if (mark === 'private' && !(own === 'private' && isPrivate())) return null;
    const parts = relative(root, join(folder, basename(file))).split(sep);
    const path = parts.join('/');
    if (path.length > PATH_MOST || parts.some((part) => part.toLowerCase() === '.git')) return null;
    const branch = sessionBranch(folder);
    return {
      root,
      change: {
        repo: repo.name,
        ...(repo.owner ? { owner: repo.owner } : {}),
        path,
        ...(branch && branch.length <= BRANCH_MOST ? { branch } : {}),
      },
    };
  }

  /** Answers the command the line is of, when it says one. */
  function note(line: string): string | undefined {
    let call: Record<string, unknown> | null = null;
    try {
      call = JSON.parse(line);
    } catch {}
    const ran = typeof call?.ran === 'string' ? call.ran : undefined;
    const file = call?.file_path ?? call?.notebook_path;
    const place = typeof file === 'string' && inRepo(file);
    if (!place) return ran;
    const by = readCard(dir())?.agents[String(call?.agent_id)] ?? '';
    const { branch, ...rest } = place.change;
    const key = JSON.stringify({ by, ...rest });
    const last = told.get(key);
    if (last && last.branch === branch && Date.now() - last.at <= AGAIN_MS) return ran;
    const waits = found.get(key) ?? wait.get(key);
    if (waits && waits.change.branch === branch) return ran;
    wait.delete(key);
    found.set(key, {
      root: place.root,
      change: { by, ...place.change },
      line,
      ...(ran && { ran }),
    });
    return ran;
  }

  /**
   * Sorts out what git ignores of all that was found, once for each repository. Where git could
   * not say, the files of that one wait for the next time, and those of the others go on. From
   * then on git is asked about each folder of its root alone, until it answers there: a folder
   * that somebody sent can lie inside the session's own repository, and only the one that stops
   * git is given up, not the repository with it.
   */
  async function sift(): Promise<void> {
    const strikes = (place: string) => failed.get(place) ?? 0;
    /** '' for a file in the root itself. */
    const placeOf = ({ root, change }: Found) =>
      `${root}\0${change.path.split('/').slice(0, -1)[0] ?? ''}`;
    /** What git is asked at once: all of a repository, or one place where it could not say. */
    const asks = new Map<string, [string, Found][]>();
    for (const file of found) {
      const place = placeOf(file[1]);
      const ask = strikes(place) > 0 ? place : file[1].root;
      if (!asks.has(ask)) asks.set(ask, []);
      asks.get(ask)?.push(file);
    }
    // One that failed before comes last: it can take all the time git has.
    for (const [ask, files] of [...asks].sort(([one], [other]) => strikes(one) - strikes(other))) {
      const root = ask.split('\0', 1)[0] as string;
      const places = [...new Set(files.map(([, one]) => placeOf(one)))];
      const paths = files.map(([, { change }]) => change.path);
      let ignored = new Set<string>();
      if (strikes(ask) >= GIVE_UP) ignored = new Set(paths);
      else if (isOwn(root)) {
        try {
          ignored = await ignoredIn(dir(), root, paths, gitMs);
          // Late once or twice, when the machine was busy, is forgiven by an answer.
          for (const place of places) failed.delete(place);
        } catch (error) {
          for (const place of places) failed.set(place, strikes(place) + 1);
          const { code, killed } = error as { code?: unknown; killed?: boolean };
          // It took too long, or the machine has no room just now: once more, the next time.
          const again = killed || code === 'EAGAIN' || code === 'EMFILE' || code === 'ENOMEM';
          if (again && places.every((place) => strikes(place) < GIVE_UP)) continue;
          // All of them when git cannot say, as where there is none.
          ignored = new Set(paths);
        }
      }
      for (const [key, one] of files) {
        const { path, branch } = one.change;
        found.delete(key);
        if (ignored.has(path)) told.set(key, { at: Date.now(), branch });
        else wait.set(key, one);
      }
    }
  }

  async function tell(
    signIn: () => Promise<{ api: OneBrainClient; workspace: string }>,
    session: string,
  ): Promise<void> {
    await sift();
    // Of a long backlog, lines that say nothing new: whatever else this process does goes first.
    if (wait.size === 0) return new Promise((resolve) => setImmediate(resolve));
    const { api, workspace } = await signIn();
    let reports = 0;
    for (const [key, { change, ran }] of [...wait]) {
      if (reports === 20) break;
      // It went with its command, or the rest of its command is not read yet.
      if (!wait.has(key) || (ran !== undefined && ran === open)) continue;
      const { by, ...file } = change;
      const isWith = (one: Change) =>
        one.by === by &&
        one.repo === file.repo &&
        one.owner === file.owner &&
        one.branch === file.branch;
      const more = [...wait]
        .filter(([other, one]) => other !== key && one.ran === ran && isWith(one.change))
        .slice(0, ran === undefined || alone ? 0 : FILES_MOST - 1);
      const also = more.map(([, one]) => one.change.path);
      reports += 1;
      let noted = [[key], ...more];
      try {
        const answer = await api.POST('/v1/workspaces/{workspace}/agent-files', {
          params: { path: { workspace } },
          body: { session: by || session, ...file, ...(also.length > 0 && { also }) },
        });
        unwrap(answer);
        // A server from before `also` notes the first file, and says nothing of how many it
        // noted: 999 of 1,000 counted as told. The others wait on, for a report each.
        if (also.length > 0 && !answer.response.headers.has(NOTED)) {
          alone = true;
          noted = [[key]];
        }
        for (const [other] of noted) {
          told.set(other as string, { at: Date.now(), branch: change.branch });
        }
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status < 400 || status >= 500 || status === 408 || status === 429) throw error;
      }
      for (const [other] of noted) wait.delete(other as string);
    }
  }

  return {
    waiting: () => {
      const now = join(dir(), TOUCHED);
      const read = `${now}.read`;
      if (seen === null) goOn();
      let lines = linesOf(read);
      // Looked at once more before it goes: a hook that had it open wrote its line a moment later.
      if (known >= lines.length && found.size + wait.size === 0) {
        // In this order: killed in between, it leaves nothing that is told again or never.
        rmSync(read, { force: true });
        rmSync(seenFile(), { force: true });
        [known, seen] = [0, ''];
        try {
          renameSync(now, read);
        } catch {} // no file was changed since
        lines = linesOf(read);
      }
      const next = lines.slice(known, known + LINES);
      known += next.length;
      let last: string | undefined;
      for (const line of new Set(next)) last = note(line);
      // A command's lines stand together: with more to read, the last one's can go on.
      open = known < lines.length ? last : undefined;
      if (next.length > 0) keepSeen();
      return found.size + wait.size > 0 || known < lines.length;
    },
    send: (signIn, session) => tell(signIn, session).finally(keepSeen),
    forget: () => told.clear(),
  };
}

/**
 * Those of these files that are nobody else's: git ignores them, so no other worktree has them. All
 * of them where there is no repository. Throws when git could not say: it is not there, or it ran
 * out of its time or its memory.
 */
async function ignoredIn(
  dir: string,
  root: string,
  paths: string[],
  ms: number,
): Promise<Set<string>> {
  // Git opens the ignore file of each folder on the way to a path, and would wait for one that is
  // no file, a FIFO say. What is below such a one stays here, and git is not asked about it.
  const odd = new Map<string, boolean>();
  const isOdd = (folder: string): boolean => {
    const file = statSync(join(root, folder, '.gitignore'), { throwIfNoEntry: false });
    return file !== undefined && !(file.isFile() && file.size <= IGNORE_MOST);
  };
  const below = paths.filter((path) =>
    path.split('/').some((_, i, parts) => {
      const folder = parts.slice(0, i).join('/');
      if (!odd.has(folder)) odd.set(folder, isOdd(folder));
      return odd.get(folder);
    }),
  );
  const rest = paths.filter((path) => !below.includes(path));
  const parts = gitParts(root);
  if (parts === null) return new Set(paths);
  if (rest.length === 0) return new Set(below);
  // With `./` a name such as `:(top)a.ts` means itself.
  const input = rest.map((path) => `./${path}`).join('\0');
  const asked = ['check-ignore', '--no-index', '-z', '--stdin'];
  const from = { root, exclude: parts.exclude };
  const said = await gitIn(dir, from, asked, input, ms).catch((error) => {
    if ((error as { code?: unknown }).code === 1) return ''; // none of them
    throw error;
  });
  const ignored = [...below, ...said.split('\0').flatMap((path) => (path ? [path.slice(2)] : []))];
  // A file that the commit has is not ignored, whatever the patterns say. Asked without the index,
  // git does not know that.
  const { commit, objects } = parts;
  const known = ignored.filter((path) => commit !== null && !path.includes('\n'));
  if (known.length === 0) return new Set(ignored);
  const names = known.map((path) => `${commit}:${path}`).join('\n');
  const held = (await gitIn(dir, { objects }, ['cat-file', '--batch-check'], names, ms)).split(
    '\n',
  );
  const kept = new Set(known.filter((_, i) => / blob \d+$/.test(held[i] ?? '')));
  return new Set(ignored.filter((path) => !kept.has(path)));
}

/**
 * What git says of a repository, beside an agent that works there with git too. The folder can be
 * one that somebody sent, and its config, hooks, index and attributes can make git start any program,
 * fetch, write and wait (DEV-33603). So git is never asked in it: it runs in an empty repository in
 * the session's own folder, and gets of the other one only the objects, or the tree it is to work in
 * with its ignore patterns. It reads no config, hook, index or attribute file there, takes no lock,
 * writes nothing and fetches nothing, and no variable of git that this process has counts.
 *
 * What it does read can still be made to cost: `objects/info/alternates` as a link to /dev/zero
 * made it take 15 GB, and an ignore file of 127 bytes all of its time. So it gets GIT_KB of memory
 * of its own and GIT_MS, and is killed at either. The memory is the shell's `ulimit -d`, which
 * Linux holds a program to. macOS takes the number and holds nobody to it, and Windows has no sh
 * here: there the time alone bounds it. A pack that git maps from the disk does not count.
 *
 * `into`: an open file that gets the answer in place of the caller, for one of megabytes, and
 * nothing of it is held in memory here. No more of it than INTO_MOST: over that git is ended, by
 * the shell's `ulimit -f`, and the call fails as it does for an answer in memory that is over
 * GIT_MOST. On Windows the time alone bounds the file.
 */
export async function gitIn(
  dir: string,
  of: { objects?: string; root?: string; exclude?: string; into?: number },
  command: string[],
  input = '',
  ms = GIT_MS,
): Promise<string> {
  const run = promisify(execFile);
  // On a Mac without the developer tools `git` opens a dialog that offers them (repo.ts).
  if (process.platform === 'darwin') await run('xcode-select', ['-p']);
  const own = join(dir, OWN_GIT);
  if (!existsSync(join(own, 'HEAD'))) {
    // Not the session's folder itself: where that is gone, messages are off or the session is over.
    if (!existsSync(own)) mkdirSync(own, { mode: 0o700 });
    for (const folder of ['refs', 'objects', 'info'])
      mkdirSync(join(own, folder), { recursive: true });
    writeWhole(own, 'HEAD', 'ref: refs/heads/none\n');
  }
  // Only who asks what is ignored: these calls come one after the other (sift).
  if (of.exclude !== undefined) writeWhole(join(own, 'info'), 'exclude', of.exclude);
  const others = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const env = {
    ...Object.fromEntries(others),
    ...{ GIT_DIR: own, GIT_WORK_TREE: of.root ?? own },
    ...(of.objects ? { GIT_OBJECT_DIRECTORY: of.objects } : {}),
    // Nothing is fetched that the objects lack, by whatever protocol.
    ...{ GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  };
  const git = ['git', '--no-pager', '--no-optional-locks', ...command];
  // The shell counts a file in pieces of 512 bytes.
  const most = of.into === undefined ? '' : `ulimit -f ${INTO_MOST / 512} 2>/dev/null; `;
  const [program = '', ...given] =
    process.platform === 'win32'
      ? git
      : ['sh', '-c', `ulimit -d ${GIT_KB} 2>/dev/null; ${most}exec "$@"`, 'sh', ...git];
  const limits = { cwd: of.root ?? own, env, timeout: ms, killSignal: 'SIGKILL' } as const;
  if (of.into !== undefined) {
    const child = spawn(program, given, { ...limits, stdio: ['ignore', of.into, 'ignore'] });
    // Killed at its time or at INTO_MOST, it has no code: then what it wrote is no whole answer.
    const [code, signal] = await once(child, 'close');
    if (code !== 0) {
      throw Object.assign(new Error(`git ended with ${code ?? signal}`), { killed: code === null });
    }
    return '';
  }
  const asked = run(program, given, { ...limits, maxBuffer: GIT_MOST });
  asked.child.stdin?.on('error', () => {}).end(input);
  return (await asked).stdout;
}

function realFolder(file: string): string | null {
  try {
    return realpathSync(dirname(file));
  } catch {
    return null; // it is gone
  }
}

function linesOf(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
