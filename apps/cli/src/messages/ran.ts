import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { gitParts, repositoryOf } from '../repo.ts';
import { findRepoRoot } from '../repo-root.ts';
import { RAN, RAN_END, TOUCHED } from './hooks.ts';
import { heldBy, maybeKept, namesIn, readCard, writeWhole } from './mail.ts';
import { gitIn } from './touched.ts';
import { wordsIn } from './wake.ts';

/**
 * A command may have begun this much before its note, written after a shell and grep start; never
 * before the previous command's end or this process's start.
 */
const LATE_MS = 1_000;
/**
 * Files are looked at this long per go, so `onebrain mcp` keeps serving: in parallel was slower and
 * took 60 MB.
 */
const GO_MS = 10;
/** The largest file that is read to see whether it changed. */
const READ_MOST = 16 * 1024 * 1024;
/** The file in a session's folder that says which repository it works in, for the other sessions. */
const ROOT = 'root';
/** How long the sessions working in a repository count as known; one that ends is seen at once. */
const BESIDE_MS = 5_000;
/** For how long the list of a commit's files is kept after the last command that needed it. */
const TREE_MS = 10 * 60_000;

/** These write no file, unless their output is led into one. */
const READS = new RegExp(
  `^(?:${[
    '\\[|awk|basename|cat|cd|cmp|column|comm|curl|cut|date|df|diff|dirname|du|echo|env|exit|export|false|file|[ef]?grep|head|id|jq',
    'less|ls|lsof|md5sum|more|nl|od|printenv|printf|ps|pwd|readlink|realpath|rg|set|sha1sum|sha256sum|sleep|sort|stat|tail',
    'test|tr|tree|true|type|uname|uniq|wait|wc|which|whoami|xxd|sed(?!.* (?:-[a-zA-Z]*i|--in-place))',
    'find(?!.* -(?:exec|execdir|delete|fprint|ok))',
    'git (?:add|blame|branch|cat-file|commit|config|describe|diff|fetch|grep|log|ls-files|ls-remote|ls-tree|merge-base|push)',
    'git (?:reflog|remote|rev-list|rev-parse|shortlog|show|status|tag|worktree)',
  ].join('|')})(?: |$)`,
);
/** These bring files that somebody wrote before: from another commit, or the stash. */
const MOVES =
  /^git (?:am|bisect|checkout|checkout-index|cherry-pick|clean|clone|merge|pull|read-tree|rebase|reset|restore|revert|sparse-checkout|stash|submodule|switch)(?: |$)/;
/** These write what a program makes: packages, builds, tests and their reports. */
const BUILDS =
  /^(?:ant|bazel|bun|bundle|cargo|cmake|composer|deno (?:cache|install|test)|docker|dotnet|gem|go|gradlew?|jest|make|mvnw?|next|ninja|npm|nx|pip3?|pipenv|playwright|pnpm|podman|poetry|pytest|rake|rollup|swift|tox|tsc|turbo|uv|vite|vitest|webpack|xcodebuild|yarn|python3? -m (?:build|pip|pytest|unittest|venv))(?: |$)/;
/** What stands in front of a program: one word, or two. */
const FRONT =
  /^(?:|[({!]+|do|then|else|if|elif|while|until|time|sudo|command|nohup|exec|npx|bunx|xargs|\w+=.*)$/s;
const FRONT_TWO = /^(?:(?:pnpm|yarn|npm) (?:exec|dlx)|(?:uv|poetry|pipenv) run|timeout \S+)$/;
/** A piece of a command line: a text in quotes, an escaped sign, the end of a command, a space, or the rest. */
const PIECES =
  /"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|&&|\|\|?|[;\n&]|[^\S\n]+|[^\s"'\\;&|]+|["'\\]/g;
/** Only spaces and tabs before the closing word: with `\s` a text of empty lines took 9.7 s. */
const GIVEN = /(?<!<)<<-?[^\S\n]*(["']?)(\w+)\1([^\n]*)\n([\s\S]*?)(?:\n[^\S\n]*\2(?=\n|$)|$)/y;
/** The most its variables add to one command: `echo "b=$a$a" "c=$b$b"` would double per word. */
const FILL_MOST = 64 * 1024;
/** What stands around a name inside a text, as in a script, or behind `=` or `>`. */
const AROUND = /[\s"'`()<>{},;=|&]+/;

type Note = {
  file: string;
  agent: string;
  cwd: string;
  command: string;
  /** Between these two it ran, in milliseconds. */
  since: number;
  until: number;
};
/**
 * One program of a command line: its words, the text it is given on the lines behind it (<<), and the
 * folder that `git -C` or `cd` names.
 */
type Part = { words: string[]; text: string; folder: string | undefined };

/**
 * The files commands of a session's agents changed (DEV-33603), as Bash says nothing of them: the
 * hook `Ran` notes each command, and this writes what changed into `touched` (touched.ts), inside
 * `onebrain mcp`. A file counts when its time is inside the command's, and its name is in the
 * command, or the current commit has it with another text, or a commit since then has it (the last
 * two only in the session's own repository, and only while no sub-agent or other session works
 * there). Git is asked for no more than what two commits hold (gitIn): no filter, hook or program the
 * repository names runs.
 *
 * Left out, as not the agent's edit or not known:
 *
 * - what git brought (MOVES) and what installs, builds and tests wrote (BUILDS): names behind them do
 *   not count, and where one is a part of the command only names do;
 * - background commands, which outlive the hook;
 * - unnamed files while git brings files (`brings` of gitParts), or where git cannot list the commit
 *   (over INTO_MOST; `warn` once per commit);
 * - unnamed files that no commit has, are gone, or were written again.
 */
export function ranCommands(options: {
  dir: () => string;
  cwd: string;
  /** Hears, once for a commit, that git could not list its files, and why. */
  warn?: (code: string) => void;
}): {
  /** Looks at the commands that were noted since. One run at a time, and it never throws. */
  look: () => void;
  /** Tells the other sessions of this machine where this one works. */
  settle: () => void;
  /** Lets go of the list of a commit's files, for a line that is over. */
  end: () => void;
} {
  const { dir, cwd: own, warn } = options;
  /** When the last command of each agent was over. */
  const last = new Map<string, number>();
  /** When a sub-agent was last at work here. */
  let helped = 0;
  const began = Date.now();
  let busy = false;
  /** The line is over: nothing is kept for a next command. */
  let ended = false;
  /** The commit that `warn` last heard of: the list of one is let go after TREE_MS, this is not. */
  let untold: string | undefined;
  /** The folders of the other sessions that say they work in this repository, and since when. */
  let beside: { at: number; folders: string[] } | undefined;
  /** Git's list of the commit: an open unlinked file, the text where the disk was full, or null. */
  let tree: { commit: string; list: number | Buffer | null } | undefined;
  let forget: NodeJS.Timeout | undefined;
  const noteHelp = () => {
    if (namesIn(dir()).some((name) => /^(?:sub|end)-/.test(name))) helped = Date.now();
  };

  /** What a file of the hook says. `writing`: the hook is not done with it. Null: nothing to look at. */
  function read(file: string): Note | 'writing' | null {
    try {
      const lines = readFileSync(file, 'utf8').split('\n');
      if (lines.at(-2) !== RAN_END) return 'writing';
      const said: Record<string, unknown> = JSON.parse(`{${lines.slice(0, -2).join(',')}}`);
      const { session_id: session, agent_id: agent = '', cwd, command, duration_ms: took } = said;
      // Another client's session has the variables of this one (hooks.ts).
      if (session !== basename(dir()) || said.backgroundTaskId !== undefined) return null;
      if (typeof command !== 'string' || typeof cwd !== 'string') return null;
      const until = Math.ceil(statSync(file).mtimeMs);
      return { file, agent: String(agent), cwd, command, since: until - Number(took ?? 0), until };
    } catch {
      return null;
    }
  }

  /** Whether another agent of this machine works in a repository, or did since then. */
  function isShared(root: string, agent: string, since: number): boolean {
    if (agent !== '' || helped >= since) return true;
    if (!beside || Date.now() - beside.at > BESIDE_MS) {
      const others = maybeKept(dir());
      beside = { at: Date.now(), folders: others.filter((one) => wordsIn(one, ROOT) === root) };
    }
    return beside.folders.some((one) => one !== dir() && heldBy(one));
  }

  const drop = () => {
    clearTimeout(forget);
    if (typeof tree?.list === 'number') closeSync(tree.list);
    tree = undefined;
  };

  /**
   * A commit's file list, asked once per commit and kept in an unlinked file rather than memory
   * (100,000 files took 60 MB). `keep` says when the reader is done with it.
   */
  async function listOf(objects: string, commit: string): Promise<number | Buffer | null> {
    clearTimeout(forget);
    if (tree?.commit === commit) return tree.list;
    drop();
    const file = join(dir(), LIST);
    const listing = ['ls-tree', '-r', '-z', commit];
    let into: number | undefined;
    let list: number | Buffer | null = null;
    try {
      // A new file of its own, never what is there under the name: that can be a link to any file.
      rmSync(file, { force: true });
      into = openSync(file, 'wx+', 0o600);
      rmSync(file, { force: true });
      await gitIn(dir(), { objects, into }, listing);
      list = into;
    } catch (error) {
      if (into !== undefined) closeSync(into);
      // A full disk looks like a missing commit, so it is asked once more, in memory (up to
      // GIT_MOST), and `warn` hears a longer list. Not after a kill (time or INTO_MOST), which
      // would recur.
      if (!(error as { killed?: boolean }).killed) {
        const said = await gitIn(dir(), { objects }, listing).catch(() => '');
        if (said !== '') list = Buffer.from(said);
      }
      // Else, as where the folder is gone, only names in a command count until the next commit, and the
      // log says so (DEV-37803).
      if (list === null && untold !== commit) {
        untold = commit;
        const { code, message } = error as NodeJS.ErrnoException;
        warn?.(
          `commit_files_not_listed (${code ?? (message.startsWith('git ended') ? message : 'error')})`,
        );
      }
    }
    tree = { commit, list };
    return list;
  }
  const keep = () => {
    clearTimeout(forget);
    forget = setTimeout(drop, TREE_MS).unref();
  };

  async function changedBy(note: Note): Promise<Set<string>> {
    const { agent, cwd, command, until } = note;
    const since = Math.min(note.since, Math.max(note.since - LATE_MS, last.get(agent) ?? began));
    const isIn = (ms: number) => ms >= since && ms <= until;
    const found = new Set<string>();
    const all = partsOf(command);
    const work = all.filter((part) => !isRead(part));
    if (work.length === 0) return found;
    const brings = ({ words }: Part) => [MOVES, BUILDS].some((one) => one.test(words.join(' ')));
    const folders = foldersOf(all, cwd);
    for (const name of namesOf(work.filter((part) => !brings(part)))) {
      for (const path of isAbsolute(name) ? [name] : [...folders].map((one) => join(one, name))) {
        const seen = await stat(path).catch(() => null);
        // By the time of its entry: after `mv` the file has its own from before.
        if (seen?.isFile() && isIn(seen.ctimeMs)) found.add(path);
      }
      // `/work/api/src/*.ts` is in a repository of its own.
      if (isAbsolute(name)) folders.add(dirname(name));
    }
    if (work.some(brings)) return found;
    // Only where the session was started: elsewhere the names have to do. And only the commit is
    // asked of git, never the folder: that can be one somebody sent (gitIn in touched.ts).
    const root = findRepoRoot(own);
    const isHere = root !== null && [...folders].some((folder) => findRepoRoot(folder) === root);
    // Nobody else has a repository without a name.
    if (!isHere || !repositoryOf(root) || isShared(root, agent, since)) return found;
    const parts = gitParts(root);
    const commit = parts?.commit;
    if (!parts || !commit) return found; // one without a commit has nothing to compare with
    // A checkout in the background is not at its commit yet, and what an open merge brought is in
    // another one.
    if (parts.brings) return found;
    const { objects } = parts;
    const list = await listOf(objects, commit);
    /** Those with a time inside the command's. Where there is none, git has nothing more to say. */
    const written: [id: string, name: string, size: number][] = [];
    let from = performance.now();
    try {
      // In the commit's order: a report names its first files.
      for (const file of list === null ? [] : filesIn(list)) {
        // No `join`: it took a fifth of all this, and `inside` left no name that it would change.
        const seen = file && lookAt(`${root}/${file[1]}`);
        if (file && seen?.isFile() && isIn(seen.mtimeMs)) written.push([...file, seen.size]);
        if (performance.now() - from > GO_MS) {
          await turn();
          from = performance.now();
        }
      }
    } finally {
      keep();
    }
    if (written.length === 0) return found;
    // A folder on the way to one can be a link into a neighbouring repository: that file is not
    // this one's. Only these few are asked for the path they really have.
    const real = await realpath(root);
    const isInside = async (name: string) =>
      (await realpath(dirname(join(root, name))).catch(() => '')) === dirname(join(real, name));
    // It may have committed them too: then the commit has them as they are now.
    const log = await gitIn(dir(), { objects }, ['log', ...LOG, sinceOf(since), commit]).catch(
      () => '',
    );
    const committed = new Set(log.split('\0'));
    for (const [id, name, size] of written) {
      const path = join(root, name);
      // Written anew with the text it had, as `sed -i` does where it replaces nothing, is no change.
      const isSame = async () => {
        const text = await readFile(path);
        return createHash('sha1').update(`blob ${text.length}\0`).update(text).digest('hex') === id;
      };
      if (!(await isInside(name))) continue;
      // One that went meanwhile is none.
      if (!committed.has(name) && size <= READ_MOST && (await isSame().catch(() => true))) continue;
      // Another git can have written it since the first look: a test of another commit, whose text
      // was then taken for the agent's (DEV-38727). What wrote it last has a note of its own, or is
      // nobody's edit.
      const now = await stat(path).catch(() => null);
      if (now?.isFile() && isIn(now.mtimeMs)) found.add(path);
    }
    return found;
  }

  /** Answers whether it did something: more can have come meanwhile. */
  async function goThrough(): Promise<boolean> {
    const notes: Note[] = [];
    for (const name of namesIn(dir()).filter((one) => one.startsWith(RAN))) {
      const note = read(join(dir(), name));
      if (note === null) rmSync(join(dir(), name), { force: true });
      else if (note !== 'writing') notes.push(note);
    }
    let did = false;
    for (const note of notes.sort((one, other) => one.until - other.until)) {
      const { agent, file, until } = note;
      const isKnown = agent === '' || readCard(dir())?.agents[agent] !== undefined;
      // It gets its address in a moment. One that ended without is nobody, and never the session.
      if (!isKnown && existsSync(join(dir(), `sub-${agent}`))) continue;
      // Whatever goes wrong with one, it is over: the next ones have their turn.
      const files = isKnown ? [...(await changedBy(note).catch(() => []))] : [];
      // As the hook `Touched` writes them. Those of one command say so: they are told together.
      const ran = files.length > 1 && { ran: `${basename(file)}-${until}` };
      const lines = files.map((path) =>
        JSON.stringify({ ...(agent && { agent_id: agent }), file_path: path, ...ran }),
      );
      if (lines.length > 0) {
        appendFileSync(join(dir(), TOUCHED), `${lines.join('\n')}\n`, { mode: 0o600 });
      }
      last.set(agent, until);
      rmSync(join(dir(), basename(file)), { force: true });
      did = true;
    }
    return did;
  }

  return {
    // Not under a look that still reads the list, or waits for git to write it: that one lets go.
    end: () => {
      ended = true;
      if (!busy) drop();
    },
    settle: () => writeWhole(dir(), ROOT, `${findRepoRoot(own) ?? ''}\n`),
    look: () => {
      noteHelp();
      if (busy) return;
      busy = true;
      const all = async () => {
        while (await goThrough());
      };
      void all()
        .catch(() => {}) // the folder is gone, or the disk is full
        .finally(() => {
          busy = false;
          if (ended) drop();
        });
    },
  };
}

/** The list of a commit's files, in the session's folder for the moment it takes to open it. */
const LIST = 'list';
/** How much of it is in memory at once, in bytes. */
const PIECE = 64 * 1024;
/** What git says of a file with a text: `100644 blob <id>`. A link is 120000, another repository 160000. */
const A_FILE = /^100\d+ blob ([0-9a-f]+)$/;
/** A tree is whatever somebody made it: a name with `..` in it leads out of the repository. */
const inside = (name: string) =>
  !name.split('/').some((part) => ['', '.', '..', '.git'].includes(part.toLowerCase()));

/** After how many entries in a row that are no file the reader of a list gets a word: 250,000 links took 60 to 106 ms in one go. */
const SKIPPED = 512;

/**
 * The files of a `git ls-tree -r -z` list with their ids, read in pieces. Yields undefined now and
 * then where no file came, for a reader that watches the time.
 */
function* filesIn(list: number | Buffer): Generator<[id: string, name: string] | undefined> {
  let piece = Buffer.allocUnsafe(PIECE);
  let held = 0;
  let from = 0;
  let skipped = 0;
  for (;;) {
    const read =
      typeof list === 'number'
        ? readSync(list, piece, held, piece.length - held, from)
        : list.copy(piece, held, from);
    if (read === 0) return; // what is left has no end: git ended each one with a 0
    from += read;
    held += read;
    let at = 0;
    for (;;) {
      const end = piece.indexOf(0, at);
      if (end < 0 || end >= held) break; // behind `held` is what was there before
      // `<mode> <kind> <id>`, a tab, which is 9, and the name.
      const tab = piece.indexOf(9, at);
      const [, id] =
        tab < 0 || tab > end ? [] : (A_FILE.exec(piece.toString('latin1', at, tab)) ?? []);
      const name = id === undefined ? '' : piece.toString('utf8', tab + 1, end);
      if (id !== undefined && name !== '' && inside(name)) {
        skipped = 0;
        yield [id, name];
      } else {
        skipped += 1;
        if (skipped % SKIPPED === 0) yield undefined;
      }
      at = end + 1;
    }
    piece.copyWithin(0, at, held);
    held -= at;
    if (held === piece.length) piece = Buffer.concat([piece, Buffer.allocUnsafe(piece.length)]);
  }
}

/** What a path is, and undefined for one that is not there or that may not be read. */
function lookAt(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/**
 * No signature checks (they run a program), and 200 commits at most: future-dated histories were
 * slow.
 */
const LOG = ['--name-only', '--format=', '--no-merges', '--no-show-signature', '-z', '-n', '200'];
const sinceOf = (ms: number): string => `--since=@${Math.floor(ms / 1000)}`;

/** The programs of a command line, in order. */
function partsOf(command: string): Part[] {
  const texts: string[] = [];
  // What a program is given on the next lines is no command, but can name a file it writes. It is
  // looked for only in front of the last end of a line: no line follows a `<<` behind that one,
  // and each one there was read on to the end of the command, 110 ms for 8,000 signs of `<<AAA`.
  const ends = command.lastIndexOf('\n');
  let line = '';
  let done = 0;
  let at = command.indexOf('<<');
  while (at >= 0 && at < ends) {
    GIVEN.lastIndex = at;
    const found = GIVEN.exec(command);
    if (found) {
      line += `${command.slice(done, at)} <<${texts.push(found[4] ?? '') - 1} ${found[3]}`;
      done = at + found[0].length;
    }
    at = command.indexOf('<<', found ? done : at + 1);
  }
  line = (line + command.slice(done)).replace(/\d?>&\d?-?/g, ' ').replaceAll('&>', '>');
  const known = new Map([['HOME', process.env.HOME ?? '']]);
  let room = FILL_MOST;
  const filled = (text: string) =>
    text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, one, other) => {
      const value = known.get(one ?? other);
      if (value === undefined || value.length > room) return all;
      room -= value.length;
      return value;
    });

  const lines: string[][] = [['']];
  // D=/work/api; sed -i ... $D/a.ts. A word is read where it ends: after each piece is quadratic.
  const learn = (word = '') => {
    const [, name, value] = /^(\w+)=(.*)$/s.exec(word) ?? [];
    if (name !== undefined) known.set(name, value as string);
  };
  for (const [piece] of line.matchAll(PIECES)) {
    const words = lines.at(-1) as string[];
    const ends = /^(?:&&|\|\|?|[;\n&])$/.test(piece);
    if (ends || /^\s/.test(piece)) {
      learn(words.at(-1));
      if (ends) lines.push(['']);
      else words.push('');
    } else {
      const inQuotes = piece.length > 1 && /^["']/.test(piece);
      const plain = inQuotes
        ? piece.slice(1, -1)
        : piece.replace(/^\\/, '').replace(/^~(?=\/)/, '$HOME');
      words.push((words.pop() ?? '') + (piece.startsWith("'") ? plain : filled(plain)));
    }
  }
  return lines.flatMap((line) => {
    const words = line.filter((word) => word !== '');
    if (words[0]) words[0] = words[0].replace(/^[({!]+/, '');
    while (words[0] !== undefined) {
      if (FRONT_TWO.test(`${words[0]} ${words[1]}`)) words.splice(0, 2);
      else if (FRONT.test(words[0])) words.shift();
      else break;
    }
    const [program] = words;
    if (program === undefined || program.startsWith('#')) return [];
    words[0] = basename(program);
    let folder = words[0] === 'cd' ? (words[1] ?? '') : undefined;
    // `git -C <folder> diff` is a `git diff`. Its options go in one cut: taken one by one out of
    // 26,000 of them, each moved all the words behind it, 1.4 seconds.
    let options = 1;
    while (words[0] === 'git' && words[options]?.startsWith('-')) {
      const option = words[options] as string;
      if (option === '-C') folder = words[options + 1];
      options += /^-[Cc]$/.test(option) ? 2 : 1;
    }
    words.splice(1, options - 1);
    const given = words.map((word) => texts[Number(/^<<(\d+)$/.exec(word)?.[1])] ?? '');
    return [{ words, folder, text: given.join('\n') }];
  });
}

/** Whether a program writes no file. */
const isRead = ({ words }: Part): boolean =>
  READS.test(words.join(' ')) &&
  !words.some((word, i) => {
    const [, target] = />{1,2}([\s\S]*)$/.exec(word) ?? [];
    return target !== undefined && !(target || words[i + 1] || '').startsWith('/dev/');
  });

/** Where a command works: the folder of the call, and each one it goes to. */
function foldersOf(parts: Part[], cwd: string): Set<string> {
  const folders = new Set([cwd]);
  let now = cwd;
  for (const { words, folder } of parts) {
    if (folder === undefined) continue;
    const there = resolve(now, folder);
    folders.add(there);
    if (words[0] === 'cd') now = there;
  }
  return folders;
}

/** What a command can have written, by the names in it. A command is whatever an agent ran. */
export const namedBy = (command: string): Set<string> =>
  namesOf(partsOf(command).filter((part) => !isRead(part)));

/** What can be the name of a file in the words of these programs. */
function namesOf(parts: Part[]): Set<string> {
  const all = parts.flatMap(({ words, text }) => [
    ...words.map((word) => word.replace(/^\d?>{1,2}/, '')),
    ...[...words, text].flatMap((one) => one.split(AROUND)),
  ]);
  return new Set(all.filter((name) => /\w/.test(name) && !/[*$\0\n]/.test(name)));
}
