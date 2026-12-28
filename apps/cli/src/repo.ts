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
 * What smallFile reads into, made at the first read and kept: `onebrain mcp` reads small files every
 * 10 seconds, and a new buffer of this size for each had an idle one collecting garbage all day. One
 * is enough: from the read to the text made of it nothing else runs, as smallFile and all that call
 * it are synchronous, and a worker thread would load a module and a buffer of its own.
 */
let small: Buffer | undefined;

/**
 * A regular file's text, or null when it is not one, is over MAX_READ, or cannot be read. A
 * repository decides where `.git`, `gitdir:` and `commondir` lead, and a link there can name a
 * device (`/dev/zero` never ends) or a FIFO (opening it waits): a session-end hook must not hang
 * or fill memory on them.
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
 * A repository as the folder map names it: the last part of a remote's URL or path
 * (`git@github.com:Ken-Technology/ken-backend.git` is `ken-backend`), without `.git`, lowercase.
 * Null when what is left is not a name. A remote's URL can carry a token, so no more of it leaves the
 * machine than this name and, for a file that an agent changed, whose repository it is (repoOwner).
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
 * The folder a repository shares with its worktrees, as the path it really has, or null where
 * there is none. So two folders are known as one repository without git (touched.ts). A `.git`
 * that is a real folder and names no other is its own. A worktree counts only when the repository
 * knows it (worktreeOf): a `.git` file, a link or a `commondir` is whatever came with a folder, and
 * can point into any repository here.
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
 * What stands in a git folder while git brings files to it: the lock of the index for as long as a
 * checkout, a merge or a reset writes them, and the rest until a merge, a pick or a rebase that
 * stopped on its way has its commit. `git commit -a` has the lock too while its hook runs: what a
 * command before it changed and did not name is then not told.
 */
const BRINGING = [
  ...['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'],
  ...['rebase-merge', 'rebase-apply'],
];

/**
 * What git needs of a repository to be asked about it from outside (gitIn in messages/touched.ts):
 * the folder of its objects, its own ignore patterns, the commit it is at, null where it has none
 * or its refs are not kept in files, and whether git brings files to it now (BRINGING). Read from the files, as the remote is, and never by running git
 * in the folder: its config and hooks are whatever came with it. Null where there is no repository.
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
 * Whether a folder is a git worktree of a repository that is somewhere else, and of which one:
 * `git` is that repository's git folder and `root` the folder it is checked out in, or `git` again
 * for a bare one. A `.git` file says so of itself, and may come in an archive somebody else made, so
 * it is believed only when the repository knows the worktree: its git folder keeps a list
 * (`worktrees/<id>`), and `gitdir` there names the `.git` file that belongs to it. Else `unclear`,
 * and nothing is told about the folder it names: the worktree was copied or moved by hand, its
 * repository is gone, or the file is not honest. Null: it is no worktree. A submodule's `.git` is a
 * file too, and names a git folder with a config of its own.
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
 * Reads a git config line by line: `urls` has the URL of each remote, by the remote's name, and
 * `take` says whether its line gave one. Read from the file, not by running git: a session-end
 * hook must not start a program that may not be there (on a Mac without the developer tools, `git`
 * opens a dialog that offers to install them).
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
 * The URL that counts among the remotes read so far, by their names: of `origin`, else of the first
 * one. With `github`, among those on github.com where there is one: a clone whose `origin` is a
 * mirror is then the same repository as a clone from GitHub. Undefined while the rest of the config
 * can still change the answer (`whole` says that there is no more), null when it names no remote.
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
/**
 * The most that is read of a git config. Git adds a section for each branch, so the file has no
 * size of its own: ken-backend's is 844 KB after 7,000 branches, and under the 256 KB of MAX_READ a
 * session there had no repository (DEV-35730). A file that somebody sent can be of any size, though,
 * and this much, 130,000 branches, takes 0.15 s on a busy machine. No line of it is longer than
 * MAX_READ, so a config that was read before is read as before.
 */
export const CONFIG_MOST = 16 * 1024 * 1024;
/**
 * An answer is kept once its file last changed this long ago: two writes in a moment can leave one
 * time. By the time of the change itself, which nobody can set, and not the one a copy brings along.
 */
const SETTLED_MS = 2_000;

/** What a config said the last time, by `github` and its path, and which file that was. */
const said = new Map<string, { file: string; url: string | null }>();

/**
 * The remote's URL in a git config file (pick), or null: it names none, or it is no config. Read in
 * pieces and only as far as it takes to know, so no more than a piece and a line are held, and a
 * config of any size whose remotes stand first, where a clone has them, costs one piece. Only a regular file is
 * opened, as in smallFile. Where the remote stands last the file is read to its end, 4 to 9 ms
 * for each MB: `onebrain mcp` asks at every look at its folder, so the answer is kept while the
 * file is the same one.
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
 * (`git@github.com:Ken-Technology/ken-backend.git` is `ken-technology`). Null when nothing does, and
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
 * The repository a session in `cwd` worked in, as a capture sends it: what the `repo` of the
 * repository's .onebrain.json says, else the name of its git remote (`origin`, else the first one).
 * Null outside a git repository, for a repository with no remote, and for a name the server would
 * not take. Never throws: a capture is sent without a repository rather than not at all.
 */
export const sessionRepo = (cwd: string): string | null => read(cwd, false)?.name ?? null;

/**
 * The repository of a file that an agent changed, with its owner. A remote on github.com counts before
 * `origin` here (pick), and only here: the folder map goes by the name that sessionRepo sends, and
 * with another one a session's memories would move to another folder. A repository that .onebrain.json
 * names has no owner: the file decides alone, so a team whose clones come from two hosts gives them one
 * name there.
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
