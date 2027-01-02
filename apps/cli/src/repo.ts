import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { findRepoRoot } from './repo-root.ts';
import { SCOPE_FILE } from './scope.ts';

// The server's own rule for a repository name.
const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
/**
 * The most a capture reads of one file here: a `.git` file, a `commondir`, a `HEAD`, a
 * `.onebrain.json`. Not the git config, which has no such size (remoteIn).
 */
export const MAX_READ = 256 * 1024;

/**
 * One read buffer, reused: `onebrain mcp` reads small files every 10 s. All readers are
 * synchronous.
 */
let small: Buffer | undefined;

/**
 * A regular file's text, else null (also over MAX_READ). Repository files may point at devices or
 * FIFOs, which must not hang a hook.
 */
function smallFile(path: string, own = false): string | null {
  try {
    // `own`: the file itself, and none that a link in its place names (gitParts).
    const stat = (own ? lstatSync : statSync)(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_READ) return null;
    const fd = openSync(path, own ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) : 'r');
    try {
      // One byte more than the cap: a file that grew past it since the stat is refused too.
      // Not zeroed: only the bytes of this read are ever made into text.
      small ??= Buffer.allocUnsafeSlow(MAX_READ + 1);
      const read = readSync(fd, small, 0, small.length, 0);
      return read > MAX_READ ? null : small.toString('utf8', 0, read);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Whether a path is a regular file that this user may read, of whatever size. Never throws. */
function isReadable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false; // it is not there, or the way to it cannot be gone
  }
}

/**
 * The repository's name as the folder map has it: last part of the remote, without `.git`,
 * lowercase, or null when that is no name. Only this (and the owner) leaves the machine, as remote
 * URLs carry tokens.
 */
export function repoName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const last = value
    .trim()
    .replace(/[/\\]+$/, '')
    .split(/[/\\:]/)
    .pop();
  const name = (last ?? '').replace(/\.git$/i, '').toLowerCase();
  return NAME.test(name) ? name : null;
}

/**
 * The repository's own git folder, or null. `.git` is that folder, or in a worktree or a submodule a
 * file naming it. The file is read only as a small regular file (smallFile).
 */
function gitFolder(root: string): string | null {
  try {
    const dot = join(root, '.git');
    if (!statSync(dot).isFile()) return dot;
    return gitDirIn(root, smallFile(dot));
  } catch {
    return null;
  }
}

/**
 * The folder that the repository shares with its worktrees: in a worktree the git folder's `commondir`
 * names it, else it is the git folder. Each is read only as a small regular file (smallFile).
 */
function sharedFolder(dir: string): string {
  const common = smallFile(join(dir, 'commondir'));
  return common === null ? dir : resolve(dir, common.trim());
}

/**
 * The shared git folder by real path, or null: tells two worktrees are one repository. A worktree
 * counts only when the repository knows it (worktreeOf), as `.git` files and links can point
 * anywhere.
 */
export function sharedGit(root: string): string | null {
  try {
    const tree = worktreeOf(root);
    if (tree !== null) return tree === 'unclear' ? null : tree.git;
    const dot = join(root, '.git');
    const isOwn = lstatSync(dot).isDirectory() && sharedFolder(dot) === dot;
    return isOwn ? realpathSync.native(dot) : null;
  } catch {
    return null;
  }
}

/** The repository's git config, or null. It is in the folder the worktrees share. */
function gitConfig(root: string): string | null {
  const dir = gitFolder(root);
  return dir === null ? null : join(sharedFolder(dir), 'config');
}

/** The most that is read of `packed-refs`, which has a line for each branch and tag. */
const REFS_MOST = 32 * 1024 * 1024;

/**
 * Present while git writes files: the index lock during checkout, merge, reset (and `commit -a`
 * hooks), the rest until a stopped merge or rebase is done.
 */
const BRINGING = [
  ...['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'],
  ...['rebase-merge', 'rebase-apply'],
];

/**
 * What git needs to be asked from outside (gitIn): objects, ignore patterns, HEAD commit (null if none,
 * or refs not kept in files), whether git is bringing files. Read from files, never by running git there: its config and hooks are
 * untrusted. Null where there is no repository.
 */
export function gitParts(
  root: string,
): { objects: string; exclude: string; commit: string | null; brings: boolean } | null {
  try {
    const dir = gitFolder(root);
    if (dir === null) return null;
    // Before the commit is read: a checkout lets go of the index a moment before it says where it is.
    const brings = BRINGING.some((name) => existsSync(join(dir, name)));
    const shared = sharedFolder(dir);
    let head = smallFile(join(dir, 'HEAD'))?.trim() ?? '';
    const [, ref] = /^ref: (refs\/\S+)$/.exec(head) ?? [];
    if (ref !== undefined && !ref.split('/').includes('..')) {
      // A branch has a file of its own, or a line among the packed ones.
      const packed = join(shared, 'packed-refs');
      const size = statSync(packed, { throwIfNoEntry: false });
      const lines = () =>
        size?.isFile() && size.size <= REFS_MOST ? readFileSync(packed, 'utf8').split('\n') : [];
      head =
        smallFile(join(shared, ref))?.trim() ??
        lines()
          .find((line) => line.endsWith(` ${ref}`))
          ?.split(' ')[0] ??
        '';
    }
    return {
      objects: join(shared, 'objects'),
      // Not one that is a link: its text is copied into the session's folder for git, and a link
      // can name any file of this user, a private key say.
      exclude: smallFile(join(shared, 'info/exclude'), true) ?? '',
      commit: /^[0-9a-f]{40}$/.test(head) ? head : null,
      brings,
    };
  } catch {
    return null;
  }
}

/**
 * The branch that is checked out where `cwd` is, or null: no repository, or no branch (a detached
 * HEAD). Read from the file, as the remote is (remoteUrl). Never throws.
 */
export function sessionBranch(cwd: string): string | null {
  try {
    const root = findRepoRoot(cwd);
    const dir = root === null ? null : gitFolder(root);
    const head = dir === null ? null : smallFile(join(dir, 'HEAD'));
    return /^ref: refs\/heads\/(.+)$/m.exec(head ?? '')?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

/** The git folder that the text of a `.git` file in `root` names, or null when it names none. */
function gitDirIn(root: string, text: string | null): string | null {
  const named = text === null ? null : /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
  return named ? resolve(root, named) : null;
}

/** The git folder of a folder whose `.git` is a file that names one, by its real path. */
export function namedGitDir(root: string): string | null {
  try {
    const named = gitDirIn(root, smallFile(join(root, '.git')));
    return named === null ? null : realpathSync.native(named);
  } catch {
    return null;
  }
}

/**
 * Whether `dir` is a worktree of a repository elsewhere. A `.git` file may come from anyone, so the
 * repository's `worktrees/<id>/gitdir` must name it back, else `unclear`. Null: not a worktree
 * (submodules have their own config).
 */
export function worktreeOf(dir: string): { git: string; root: string } | 'unclear' | null {
  const dot = join(dir, '.git');
  try {
    if (!statSync(dot, { throwIfNoEntry: false })?.isFile()) return null;
  } catch {
    return null; // nobody can look into the folder, and it counts as private for that
  }
  const text = smallFile(dot);
  const named = gitDirIn(dir, text);
  if (named === null) return text === null ? 'unclear' : null;
  const common = smallFile(join(named, 'commondir'));
  if (common === null) {
    const isListed = basename(dirname(named)) === 'worktrees';
    // With a config that can be read, of whatever size, it is a git folder of its own.
    return isListed && !isReadable(join(named, 'config')) ? 'unclear' : null;
  }
  try {
    const entry = realpathSync.native(named);
    const git = realpathSync.native(resolve(entry, common.trim()));
    const back = resolve(entry, (smallFile(join(entry, 'gitdir')) ?? '').trim());
    // By the folder's real path: a link in the place of the file would lead to another's.
    const isKnown =
      dirname(entry) === join(git, 'worktrees') &&
      lstatSync(dot).isFile() &&
      basename(back) === '.git' &&
      realpathSync.native(dirname(back)) === realpathSync.native(dir);
    if (isKnown) return { git, root: basename(git) === '.git' ? dirname(git) : git };
  } catch {} // a part of it is gone
  return 'unclear';
}

/**
 * Remote URLs from a git config line by line, without running git (it may not exist, and on a Mac
 * it opens a dialog).
 */
function remoteLines(): { urls: Map<string, string>; take: (raw: string) => boolean } {
  const urls = new Map<string, string>();
  let remote: string | null = null;
  const take = (raw: string): boolean => {
    const line = raw.trim();
    if (line.startsWith('[')) {
      remote = /^\[remote\s+"([^"]+)"\]/.exec(line)?.[1] ?? null;
      return false;
    }
    if (remote === null || urls.has(remote)) return false;
    const url = /^url\s*=\s*(.*)$/i
      .exec(line)?.[1]
      ?.trim()
      .replace(/^"(.*)"$/, '$1');
    if (url) urls.set(remote, url);
    return Boolean(url);
  };
  return { urls, take };
}

const isGithub = (url: string) => /^(?:(?:www|ssh)\.)?github\.com$/i.test(hostAndPath(url).host);

/**
 * `origin`, else the first; with `github`, a github.com one preferred (a mirror origin is then the
 * same repository). Undefined: more config may change it; null: no remote.
 */
function pick(
  urls: Map<string, string>,
  whole: boolean,
  github: boolean,
): string | null | undefined {
  const origin = urls.get('origin');
  const there = github ? [...urls.values()].filter(isGithub) : [];
  if (origin !== undefined && (!github || isGithub(origin))) return origin;
  if (there[0] !== undefined && (origin !== undefined || whole)) return there[0];
  return whole ? (origin ?? urls.values().next().value ?? null) : undefined;
}

/** The URL of the `origin` remote in the text of a git config, else of its first remote, or null. */
export function remoteUrl(config: string): string | null {
  const { urls, take } = remoteLines();
  for (const line of config.split('\n')) take(line);
  return pick(urls, true, false) ?? null;
}

/** How much of a git config is read at once. */
const PIECE = 64 * 1024;
/** The most read of a git config, over MAX_READ as thousands of branches exceed that (DEV-35730). */
export const CONFIG_MOST = 16 * 1024 * 1024;
/**
 * An answer is kept once its file last changed this long ago: two writes in a moment can leave one
 * time. By the time of the change itself, which nobody can set, and not the one a copy brings along.
 */
const SETTLED_MS = 2_000;

/** What a config said the last time, by `github` and its path, and which file that was. */
const said = new Map<string, { file: string; url: string | null }>();

/**
 * The remote URL in a config, or null: it names none, or is no config. Read in pieces only as far
 * as needed; regular files only. Cached per file, as `onebrain mcp` asks at every look.
 */
function remoteIn(path: string, github: boolean): string | null {
  let fd: number | undefined;
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    const key = `${github}\0${path}`;
    const file = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(' ');
    const last = said.get(key);
    if (last?.file === file) return last.url;
    const keep = (url: string | null) => {
      if (said.size >= 100) said.clear();
      if (Date.now() - stat.ctimeMs >= SETTLED_MS) said.set(key, { file, url });
      return url;
    };
    fd = openSync(path, 'r');
    const { urls, take } = remoteLines();
    const buffer = Buffer.allocUnsafe(PIECE);
    const text = new StringDecoder('utf8');
    let rest = '';
    for (let all = 0; all < CONFIG_MOST; ) {
      const read = readSync(fd, buffer, 0, PIECE, null);
      if (read === 0) {
        take(rest + text.end());
        return keep(pick(urls, true, github) ?? null);
      }
      all += read;
      const lines = (rest + text.write(buffer.subarray(0, read))).split('\n');
      rest = lines.pop() ?? '';
      // No line of a config, wherever in a piece it starts.
      if (rest.length > MAX_READ || lines.some((line) => line.length > MAX_READ)) break;
      // Asked only when a line said something new: most of a big config is branches.
      let isNew = false;
      for (const line of lines) isNew = take(line) || isNew;
      const url = isNew ? pick(urls, false, github) : undefined;
      if (url !== undefined) return keep(url);
    }
    return keep(null);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The host of a remote's URL, without its port, and the path there. Both empty for a folder of this
 * machine. Nothing before the host counts: a token can stand there.
 */
function hostAndPath(url: string): { host: string; path: string } {
  const [, host = '', path = ''] =
    /^(?!file:)[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/]*)\/(.*)$/i.exec(url.trim()) ??
    /^(?:[^/\\:]+@)?([^/\\:]{2,}):(?!\/\/)(.*)$/.exec(url.trim()) ??
    [];
  return { host: host.replace(/:\d*$/, ''), path };
}

/**
 * Whose repository a remote's URL says it is, lowercase: what stands before the name
 * (`git@github.com:Acme-Labs/acme-backend.git` is `acme-labs`). Null when nothing does, and
 * for a folder of this machine, whose path says nothing to another one.
 */
export function repoOwner(url: string): string | null {
  const before = hostAndPath(url)
    .path.split('/')
    .filter((part) => part !== '' && part !== '_git') // Azure has that word in one of its two URLs
    .slice(0, -1);
  const owner = (before.pop() ?? '').toLowerCase();
  return NAME.test(owner) ? owner : null;
}

/** A repository: its name, and whose it is where its remote says so. */
export type Repository = { name: string; owner: string | null };

/**
 * The repository a capture sends: .onebrain.json `repo`, else the remote's name; null otherwise.
 * Never throws.
 */
export const sessionRepo = (cwd: string): string | null => read(cwd, false)?.name ?? null;

/**
 * For a changed file: a github.com remote before `origin` (only here; the folder map goes by
 * sessionRepo's name). A name from .onebrain.json has no owner.
 */
export const repositoryOf = (cwd: string): Repository | null => read(cwd, true);

/** What .onebrain.json says, else the remote of the git config: with `github`, one there first. */
function read(cwd: string, github: boolean): Repository | null {
  try {
    const root = findRepoRoot(cwd);
    const text = smallFile(join(root ?? resolve(cwd), SCOPE_FILE));
    if (text !== null) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const said = (parsed as { repo?: unknown }).repo;
          // A file that names a repository decides, even when the name cannot be used.
          if (typeof said === 'string' && said.trim() !== '') {
            const name = repoName(said);
            return name === null ? null : { name, owner: null };
          }
        }
      } catch {}
    }
    if (root === null) return null;
    const config = gitConfig(root);
    const url = config === null ? null : remoteIn(config, github);
    const name = repoName(url);
    return name === null ? null : { name, owner: repoOwner(url as string) };
  } catch {
    return null;
  }
}
