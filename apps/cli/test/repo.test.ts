import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import capture from '../src/commands/capture.ts';
import {
  MAX_READ,
  remoteUrl,
  repoName,
  repoOwner,
  repositoryOf,
  sessionRepo,
  sharedGit,
} from '../src/repo.ts';
import { SCOPE_FILE } from '../src/scope.ts';
import { fakeApi, testIo } from './helpers.ts';

/** A git repository in a temp folder, with `remotes` by name. */
function gitRepo(remotes: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'onebrain-repo-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  git('init', '-q');
  for (const [name, url] of Object.entries(remotes)) git('remote', 'add', name, url);
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  return root;
}

describe('repoName', () => {
  it('is the last part of a remote, without .git, lowercase', () => {
    for (const [given, name] of [
      ['git@github.com:Ken-Technology/ken-backend.git', 'ken-backend'],
      ['https://github.com/Ken-Technology/Ken-Frontend', 'ken-frontend'],
      ['https://origin.cursor.com/ken-so/onebrain-app.git/', 'onebrain-app'],
      ['ssh://git@host:2222/team/dev-workstation.git', 'dev-workstation'],
      ['C:\\work\\Construction', 'construction'],
      ['  ken-mail  ', 'ken-mail'],
    ] as const) {
      expect(repoName(given), given).toBe(name);
    }
  });

  it('is null for what is not a name', () => {
    for (const given of ['', '   ', '.git', 'has space', '-leading', 'a'.repeat(101), 7, null]) {
      expect(repoName(given), String(given)).toBeNull();
    }
  });
});

describe('repoOwner', () => {
  it('is what stands before the name in a remote, however it is written, lowercase', () => {
    for (const [given, owner] of [
      ['git@github.com:Ken-Technology/ken-backend.git', 'ken-technology'],
      ['github:Ken-Technology/ken-backend', 'ken-technology'], // a host of ~/.ssh/config
      ['https://github.com/Ken-Technology/Ken-Frontend', 'ken-technology'],
      ['https://origin.cursor.com/ken-so/onebrain-app.git/', 'ken-so'],
      ['ssh://git@host:2222/team/dev-workstation.git', 'team'],
      ['https://gitlab.com/group/sub/api.git', 'sub'],
      // One repository at Azure, by its two URLs.
      ['https://dev.azure.com/org/project/_git/api', 'project'],
      ['git@ssh.dev.azure.com:v3/org/project/api', 'project'],
    ] as const) {
      expect(repoOwner(given), given).toBe(owner);
    }
  });

  it('is null where nothing says whose it is: a host alone, a folder of this machine', () => {
    for (const given of [
      'https://github.com/api.git',
      'https://bot:ghp_secret@git.example.com/api.git',
      'https://bot:ghp/secret@git.example.com/api.git',
      'git@example.com:api.git',
      '/srv/git/api.git',
      '../acme/api',
      'file:///srv/git/api.git',
      'C:\\work\\api',
      'https://git.sr.ht/has space/api',
      '',
    ]) {
      expect(repoOwner(given), given).toBeNull();
    }
  });
});

describe('repositoryOf', () => {
  it('has an owner from the remote, and none where .onebrain.json names the repository', () => {
    const root = gitRepo({ origin: 'https://github.com/Acme/api.git' });
    expect(repositoryOf(join(root, 'src'))).toEqual({ name: 'api', owner: 'acme' });
    writeFileSync(join(root, SCOPE_FILE), '{"repo":"api"}');
    expect(repositoryOf(root)).toEqual({ name: 'api', owner: null });
    expect(repositoryOf(gitRepo())).toBeNull();
  });

  it('is the one on github.com where a remote is there, so a clone of its mirror is the same one', () => {
    const mirror = 'https://origin.cursor.com/ken-so/onebrain-app.git';
    const theirs = { name: 'onebrain-app', owner: 'ken-technology' };
    for (const url of [
      'https://github.com/Ken-Technology/onebrain-app.git',
      'https://bot:secret@github.com/Ken-Technology/onebrain-app',
      'git@github.com:Ken-Technology/onebrain-app.git',
      'ssh://git@github.com/Ken-Technology/onebrain-app.git',
      'ssh://git@ssh.github.com:443/Ken-Technology/onebrain-app.git',
      'https://www.GitHub.com/Ken-Technology/onebrain-app',
    ]) {
      expect(repositoryOf(gitRepo({ origin: url })), url).toEqual(theirs);
      expect(repositoryOf(gitRepo({ origin: mirror, github: url })), url).toEqual(theirs);
    }
    // Of two there `origin` counts, else the first.
    const parent = 'https://github.com/other/parent.git';
    const own = 'git@github.com:Ken-Technology/onebrain-app.git';
    expect(repositoryOf(gitRepo({ upstream: parent, origin: own }))).toEqual(theirs);
    expect(repositoryOf(gitRepo({ origin: mirror, github: own, upstream: parent }))).toEqual(
      theirs,
    );
  });

  it('is the one of `origin`, else of the first remote, where none is on github.com', () => {
    const mirror = 'https://origin.cursor.com/ken-so/onebrain-app.git';
    for (const url of [
      'https://github.com.example.com/acme/api.git',
      'https://notgithub.com/acme/api.git',
      'https://example.com/github.com/acme/api.git',
      'https://github.com@example.com/acme/api.git',
      'https://github.com:secret@example.com/acme/api.git',
      'git@example.com:github.com/acme/api.git',
      '/srv/github.com/acme/api.git',
    ]) {
      expect(repositoryOf(gitRepo({ backup: url, origin: mirror })), url).toEqual({
        name: 'onebrain-app',
        owner: 'ken-so',
      });
    }
    expect(repositoryOf(gitRepo({ backup: 'https://example.com/acme/api.git' }))).toEqual({
      name: 'api',
      owner: 'acme',
    });
  });

  it('leaves the repository of a capture as it is: a memory goes to the folder of that name', () => {
    const root = gitRepo({
      origin: 'https://git.example.com/team/shop.git',
      github: 'https://github.com/Acme/shop-web.git',
    });
    expect(repositoryOf(root)).toEqual({ name: 'shop-web', owner: 'acme' });
    expect(sessionRepo(root)).toBe('shop');
  });
});

describe('sessionRepo', () => {
  it("is the name of the repository's origin remote, from any folder in it", () => {
    const root = gitRepo({
      upstream: 'https://github.com/other/fork-parent.git',
      origin: 'git@github.com:Ken-Technology/Ken-Backend.git',
    });
    expect(sessionRepo(root)).toBe('ken-backend');
    expect(sessionRepo(join(root, 'src', 'deep'))).toBe('ken-backend');
  });

  it('never sends a token a remote carries: only the name', () => {
    const token = ['ghp', 'x'.repeat(30)].join('_');
    const root = gitRepo({ origin: `https://bot:${token}@github.com/Ken-Technology/ken-mail.git` });
    expect(sessionRepo(root)).toBe('ken-mail');
  });

  it('takes the first remote when there is no origin, and none when there is no remote', () => {
    expect(sessionRepo(gitRepo({ github: 'https://github.com/Ken-Technology/demetraai' }))).toBe(
      'demetraai',
    );
    expect(sessionRepo(gitRepo())).toBeNull();
  });

  it('reads a worktree and a submodule, whose .git is a file that names the git folder', () => {
    const main = gitRepo({ origin: 'git@github.com:Ken-Technology/onebrain-app.git' });
    // A worktree: .git names <main>/.git/worktrees/<name>, whose commondir names <main>/.git.
    const gitdir = join(main, '.git', 'worktrees', 'side');
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    const tree = mkdtempSync(join(tmpdir(), 'onebrain-tree-'));
    writeFileSync(join(tree, '.git'), `gitdir: ${gitdir}\n`);
    mkdirSync(join(tree, 'apps'));
    expect(sessionRepo(join(tree, 'apps'))).toBe('onebrain-app');
    // A submodule: .git names a folder with a config of its own, by a relative path.
    const sub = join(main, 'vendor', 'lib');
    mkdirSync(join(main, '.git', 'modules', 'lib'), { recursive: true });
    writeFileSync(
      join(main, '.git', 'modules', 'lib', 'config'),
      '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/team/Lib.git\n',
    );
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, '.git'), 'gitdir: ../../.git/modules/lib\n');
    expect(sessionRepo(sub)).toBe('lib');
    // A .git file that names nothing readable: no repository, and no throw.
    writeFileSync(join(tree, '.git'), 'gitdir: /no/such/folder\n');
    expect(sessionRepo(tree)).toBeNull();
  });

  it('reads only small regular files where .git, gitdir: and commondir lead', () => {
    const origin = 'git@github.com:Ken-Technology/onebrain-app.git';
    // A config, a commondir or a .onebrain.json that is a link to a device that never ends: the
    // hook neither hangs nor fills memory, and sends no repository (or falls to the remote).
    const linked = gitRepo({ origin });
    rmSync(join(linked, '.git', 'config'));
    symlinkSync('/dev/zero', join(linked, '.git', 'config'));
    expect(sessionRepo(linked)).toBeNull();
    const main = gitRepo({ origin });
    const gitdir = join(main, '.git', 'worktrees', 'side');
    mkdirSync(gitdir, { recursive: true });
    symlinkSync('/dev/zero', join(gitdir, 'commondir'));
    const tree = mkdtempSync(join(tmpdir(), 'onebrain-tree-'));
    writeFileSync(join(tree, '.git'), `gitdir: ${gitdir}\n`);
    // No commondir read: the worktree's own folder has no config.
    expect(sessionRepo(tree)).toBeNull();
    const scoped = gitRepo({ origin });
    symlinkSync('/dev/zero', join(scoped, SCOPE_FILE));
    expect(sessionRepo(scoped)).toBe('onebrain-app');
    // A config over the cap is not read either: a real one is a few hundred bytes.
    const big = gitRepo();
    writeFileSync(
      join(big, '.git', 'config'),
      `[remote "origin"]\n\turl = ${origin}\n${'#'.repeat(MAX_READ)}\n`,
    );
    expect(sessionRepo(big)).toBeNull();
    // A gitdir: that names a device: the same.
    writeFileSync(join(tree, '.git'), 'gitdir: /dev/zero\n');
    expect(sessionRepo(tree)).toBeNull();
  });

  it('reads the config as git writes it: sections, quoted values, other keys', () => {
    const config = [
      '[core]',
      '\trepositoryformatversion = 0',
      '[remote "upstream"]',
      '\tfetch = +refs/heads/*:refs/remotes/upstream/*',
      '\turl = "https://github.com/other/parent.git"',
      '[branch "main"]',
      '\tremote = origin',
      '\turl = not-a-remote-url',
      '[remote "origin"]',
      '\tURL = git@github.com:Ken-Technology/ken-backend.git',
      '\tpushurl = git@github.com:Ken-Technology/elsewhere.git',
    ].join('\r\n');
    expect(remoteUrl(config)).toBe('git@github.com:Ken-Technology/ken-backend.git');
    expect(remoteUrl(config.replace('"origin"', '"github"'))).toBe(
      'https://github.com/other/parent.git',
    );
    expect(remoteUrl('[core]\n\tbare = false\n')).toBeNull();
  });

  it('is what .onebrain.json says, before the remote', () => {
    const root = gitRepo({ origin: 'git@github.com:Ken-Technology/some-fork.git' });
    writeFileSync(join(root, SCOPE_FILE), JSON.stringify({ scope: ['x'], repo: 'Ken-Backend' }));
    expect(sessionRepo(join(root, 'src'))).toBe('ken-backend');
    // A name that cannot be used is no repository: never the remote behind the file's back.
    writeFileSync(join(root, SCOPE_FILE), JSON.stringify({ repo: 'not a name' }));
    expect(sessionRepo(root)).toBeNull();
    // A file that names none, or cannot be read, leaves the remote.
    for (const body of ['{"scope": ["x"]}', '{"repo": ""}', '{"repo": 7}', 'not json', '[]']) {
      writeFileSync(join(root, SCOPE_FILE), body);
      expect(sessionRepo(root), body).toBe('some-fork');
    }
  });

  it('is null outside a git repository, and never throws', () => {
    const plain = mkdtempSync(join(tmpdir(), 'onebrain-plain-'));
    expect(sessionRepo(plain)).toBeNull();
    expect(sessionRepo(join(plain, 'missing', 'folder'))).toBeNull();
    // Outside a repository the file still names one: a folder of notes can belong to a repository.
    writeFileSync(join(plain, SCOPE_FILE), JSON.stringify({ repo: 'ken-plugins' }));
    expect(sessionRepo(plain)).toBe('ken-plugins');
  });
});

// DEV-33603: a folder that somebody sent passed for a worktree of the session's own repository in
// four ways, so git ran in it. And a worktree with relative paths, which git 2.48 can write, was
// taken for none.
describe('sharedGit', () => {
  const folder = () => mkdtempSync(join(tmpdir(), 'onebrain-tree-'));
  /** A worktree of `own`, as `git worktree add` leaves it. */
  const worktree = (own: string, name: string, from: (start: string, to: string) => string) => {
    const tree = folder();
    const git = join(own, '.git/worktrees', name);
    mkdirSync(git, { recursive: true });
    writeFileSync(join(git, 'commondir'), '../..\n');
    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/side\n');
    writeFileSync(join(git, 'gitdir'), `${from(git, join(tree, '.git'))}\n`);
    writeFileSync(join(tree, '.git'), `gitdir: ${from(tree, git)}\n`);
    return tree;
  };

  it('is the same for a repository and its worktrees, with whole paths or relative ones', () => {
    const own = gitRepo();
    const shared = realpathSync(join(own, '.git'));
    expect(sharedGit(own)).toBe(shared);
    expect(sharedGit(worktree(own, 'whole', (_, to) => to))).toBe(shared);
    expect(sharedGit(worktree(own, 'relative', relative))).toBe(shared);
    expect(sharedGit(folder())).toBeNull();
  });

  it('takes no folder for a worktree that only says it is one', () => {
    const own = gitRepo();
    const whole = worktree(own, 'whole', (_, to) => to);
    /** The files of a worktree in a git folder that came with a folder: it names the repository, and itself. */
    const posing = (git: string, back: string) => {
      mkdirSync(git, { recursive: true });
      writeFileSync(join(git, 'commondir'), `${own}/.git\n`);
      writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/evil\n');
      writeFileSync(join(git, 'gitdir'), `${back}\n`);
    };
    const [one, two, three, five] = [folder(), folder(), folder(), folder()];
    const four = join(own, 'sent');
    // A real `.git` folder with a `commondir`.
    posing(join(one, '.git'), join(one, '.git'));
    // A `.git` file that names a folder of its own.
    posing(join(two, 'fake'), join(two, '.git'));
    writeFileSync(join(two, '.git'), 'gitdir: ./fake\n');
    // A `.git` that is a link to the `.git` file of a real worktree.
    symlinkSync(join(whole, '.git'), join(three, '.git'));
    // Inside the repository, by paths from where the session runs.
    posing(join(four, '.git'), 'sent/.git');
    writeFileSync(join(four, '.git/commondir'), '../../.git\n');
    expect([one, two, three, four].map(sharedGit)).toEqual([null, null, null, null]);
    // And a `.git` file that names the git folder of a real worktree, or the repository's own.
    writeFileSync(join(five, '.git'), `gitdir: ${own}/.git/worktrees/whole\n`);
    expect(sharedGit(five)).toBeNull();
    writeFileSync(join(five, '.git'), `gitdir: ${own}/.git\n`);
    expect(sharedGit(five)).toBeNull();
  });
});

describe('capture and the repository', () => {
  const W = '/v1/workspaces/kenso';
  const stored = () =>
    fakeApi({
      [`POST ${W}/sources`]: () => ({ status: 201, body: { id: 's1', duplicate: false } }),
    });

  it('sends the repository --repo names, as its name', async () => {
    const { api, calls } = stored();
    const t = testIo({ api, stdin: 'transcript' });
    expect(
      await capture.run(['-', '--repo', 'git@github.com:Ken-Technology/Ken-Backend.git'], t.io),
    ).toBe(0);
    expect(calls[0]?.form?.get('repo')).toBe('ken-backend');
  });

  it("sends the repository of --cwd's folder", async () => {
    const root = gitRepo({ origin: 'https://github.com/Ken-Technology/onebrain-app.git' });
    const { api, calls } = stored();
    const t = testIo({ api, stdin: 'transcript' });
    expect(await capture.run(['-', '--cwd', join(root, 'src')], t.io)).toBe(0);
    expect(calls[0]?.form?.get('repo')).toBe('onebrain-app');
  });

  it('sends no repository without the flags, for a folder with none, or for a name that is not one', async () => {
    const { api, calls } = stored();
    const t = testIo({ api, stdin: 'transcript' });
    const plain = mkdtempSync(join(tmpdir(), 'onebrain-plain-'));
    expect(await capture.run(['-'], t.io)).toBe(0);
    expect(await capture.run(['-', '--cwd', plain], t.io)).toBe(0);
    expect(await capture.run(['-', '--repo', 'not a name'], t.io)).toBe(0);
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.form?.has('repo')).toBe(false);
  });

  it('refuses --repo together with --cwd', async () => {
    const { api, calls } = stored();
    const t = testIo({ api, stdin: 'transcript' });
    expect(await capture.run(['-', '--repo', 'a', '--cwd', '.'], t.io)).toBe(2);
    expect(t.stderr()).toContain('--repo <name> | --cwd <dir>');
    expect(calls).toHaveLength(0);
  });
});
