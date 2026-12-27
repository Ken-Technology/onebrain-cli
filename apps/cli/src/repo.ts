import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { findRepoRoot } from './repo-root.ts';
import { SCOPE_FILE } from './scope.ts';

// The server's own rule for a repository name.
const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
/** The most a capture reads of one file here: a `.git` file, a `commondir`, a git config, a `.onebrain.json`. */
export const MAX_READ = 256 * 1024;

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
      const buffer = Buffer.alloc(MAX_READ + 1);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      return read > MAX_READ ? null : buffer.subarray(0, read).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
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

/** The text of the repository's git config, or null. It is in the folder the worktrees share. */
function gitConfig(root: string): string | null {
  const dir = gitFolder(root);
  return dir === null ? null : smallFile(join(sharedFolder(dir), 'config'));
}

/** The most that is read of `packed-refs`, which has a line for each branch and tag. */
const REFS_MOST = 32 * 1024 * 1024;

/**
 * What git needs of a repository to be asked about it from outside (gitIn in messages/touched.ts):
 * the folder of its objects, its own ignore patterns, and the commit it is at, null where it has none
 * or its refs are not kept in files. Read from the files, as the remote is, and never by running git
 * in the folder: its config and hooks are whatever came with it. Null where there is no repository.
 */
export function gitParts(
  root: string,
): { objects: string; exclude: string; commit: string | null } | null {
  try {
    const dir = gitFolder(root);
    if (dir === null) return null;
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
    return isListed && smallFile(join(named, 'config')) === null ? 'unclear' : null;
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
 * The URL of each remote in a git config, by the remote's name. Read from the file, not by running
 * git: a session-end hook must not start a program that may not be there (on a Mac without the
 * developer tools, `git` opens a dialog that offers to install them).
 */
function remotesOf(config: string): Map<string, string> {
  const urls = new Map<string, string>();
  let remote: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      remote = /^\[remote\s+"([^"]+)"\]/.exec(line)?.[1] ?? null;
      continue;
    }
    if (remote === null || urls.has(remote)) continue;
    const url = /^url\s*=\s*(.*)$/i
      .exec(line)?.[1]
      ?.trim()
      .replace(/^"(.*)"$/, '$1');
    if (url) urls.set(remote, url);
  }
  return urls;
}

/** The URL of the `origin` remote in a git config, else of its first remote, or null. */
export function remoteUrl(config: string): string | null {
  const urls = remotesOf(config);
  return urls.get('origin') ?? urls.values().next().value ?? null;
}

/**
 * remoteUrl among the remotes on github.com, where there is one: a clone whose `origin` is a mirror
 * is then the same repository as a clone from GitHub.
 */
function sharedUrl(config: string): string | null {
  const urls = remotesOf(config);
  const there = [...urls].filter(([, url]) =>
    /^(?:(?:www|ssh)\.)?github\.com$/i.test(hostAndPath(url).host),
  );
  return new Map(there).get('origin') ?? there[0]?.[1] ?? remoteUrl(config);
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
export const sessionRepo = (cwd: string): string | null => read(cwd, remoteUrl)?.name ?? null;

/**
 * The repository of a file that an agent changed, with its owner. A remote on github.com counts before
 * `origin` here (sharedUrl), and only here: the folder map goes by the name that sessionRepo sends, and
 * with another one a session's memories would move to another folder. A repository that .onebrain.json
 * names has no owner: the file decides alone, so a team whose clones come from two hosts gives them one
 * name there.
 */
export const repositoryOf = (cwd: string): Repository | null => read(cwd, sharedUrl);

/** What .onebrain.json says, else the remote of the git config that `pick` answers. */
function read(cwd: string, pick: (config: string) => string | null): Repository | null {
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
    const url = config === null ? null : pick(config);
    const name = repoName(url);
    return name === null ? null : { name, owner: repoOwner(url as string) };
  } catch {
    return null;
  }
}
