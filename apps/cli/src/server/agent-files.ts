import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

// What the orchestration part puts outside its own folder, for the agents of this machine: the command
// `share-comments`, by which they read and answer what people say on their pages, and the guide to it, as
// a skill of each Claude Code account. Both have a mark. What is there without it is somebody's own, and
// so is a link, wherever it leads: they stay as they are, and nothing is written through a link.

const MADE = 'Made by onebrain server up, which writes it again each time.';
const HEAD = `#!/bin/sh\n# ${MADE}\n`;
/**
 * The mark of the guide: a file in its folder. After its first line it names the files that were put
 * there, one a line, so that a file somebody adds beside them stays. `..` is the folder above, when it
 * was made for the guide.
 */
const MARK = '.made-by-onebrain';
const ABOVE = '..';

/** What is at the path itself, and not where a link there leads. */
const at = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/**
 * Writes a file in one move: into a file beside it that this call makes, under a name nobody can know
 * before, and then to its name. What is there under any name is never opened, so a file or a link of
 * somebody's own is never written to. A link at the file's own name is replaced, and not followed.
 */
function place(path: string, content: string | Buffer, mode: number): void {
  const draft = join(dirname(path), `.${basename(path)}.${randomBytes(12).toString('hex')}`);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
  const file = openSync(draft, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
  try {
    try {
      const bytes = Buffer.from(content);
      for (let done = 0; done < bytes.length; ) done += writeSync(file, bytes, done);
    } finally {
      closeSync(file);
    }
    renameSync(draft, path);
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
}

const commandOf = (home: string) => join(home, '.local/bin/share-comments');
function isCommandOurs(file: string): boolean {
  const it = at(file);
  return !it || (it.isFile() && readFileSync(file, 'utf8').startsWith(HEAD));
}

/**
 * Where the guide is in each account. A folder with such a name that nobody worked in is none. Of an
 * account whose folder, or whose `skills` in it, is a link, `linked` hears the link: the guide would be
 * written to where it leads.
 */
function guidesOf(home: string, linked: (path: string) => void = () => {}): string[] {
  const guides: string[] = [];
  for (const name of readdirSync(home).filter((one) => /^\.claude(-.+)?$/.test(one))) {
    const account = join(home, name);
    if (!existsSync(join(account, 'projects'))) continue;
    const skills = join(account, 'skills');
    const link = [account, skills].find((one) => at(one)?.isSymbolicLink());
    if (link) linked(link);
    else guides.push(join(skills, 'share-comments'));
  }
  return guides;
}
/** Ours: none yet, a folder with the mark, or one with nothing in it. */
function isGuideOurs(folder: string): boolean {
  const it = at(folder);
  if (!it) return true;
  return it.isDirectory() && (!!at(join(folder, MARK))?.isFile() || !readdirSync(folder).length);
}

/** What the mark says was put into the folder: its files, and whether the folder above was made too. */
function putInto(guide: string): { files: string[]; above: boolean } {
  const mark = join(guide, MARK);
  const lines = at(mark)?.isFile() ? readFileSync(mark, 'utf8').split('\n').slice(1) : [];
  // A name that leads out of the folder is none of ours, whoever wrote it there.
  const inside = (one: string) =>
    one !== '' && !one.startsWith('/') && !one.split('/').some((part) => /^\.{0,2}$/.test(part));
  return { files: lines.filter(inside), above: lines.includes(ABOVE) };
}
const markOf = (files: string[], above: boolean) =>
  `${[MADE, ...(above ? [ABOVE] : []), ...files].join('\n')}\n`;

/** The files in a folder of the code, by their path in it. A link there is no file of the guide. */
function filesIn(folder: string, under = ''): string[] {
  return readdirSync(join(folder, under), { withFileTypes: true }).flatMap((one) => {
    const path = under ? `${under}/${one.name}` : one.name;
    if (one.isDirectory()) return filesIn(folder, path);
    return one.isFile() ? [path] : [];
  });
}

/**
 * The folders between the guide's and a file in it, made when `make` says so. Null when one of them
 * is no folder: a link there leads to somebody's own.
 */
function wayTo(guide: string, file: string, make: boolean): string | null {
  let folder = guide;
  for (const part of file.split('/').slice(0, -1)) {
    folder = join(folder, part);
    if (!at(folder) && make) mkdirSync(folder);
    if (!at(folder)?.isDirectory()) return null;
  }
  return join(guide, file);
}

/**
 * Takes these files of the guide away, and the folders in it that then hold nothing. Answers whether
 * one of them was there.
 */
function takeFiles(guide: string, files: string[]): boolean {
  let took = false;
  for (const file of files) {
    const path = wayTo(guide, file, false);
    if (!path || !at(path)?.isFile()) continue;
    rmSync(path);
    took = true;
    for (let folder = dirname(path); folder !== guide; folder = dirname(folder)) {
      if (readdirSync(folder).length) break;
      rmdirSync(folder);
    }
  }
  return took;
}

/** Does it, or says which path it could not do it to: one of them keeps nothing from the others. */
function attempt(path: string, failed: string, say: (line: string) => void, work: () => void) {
  try {
    work();
  } catch (error) {
    say(`${path} ${failed}: ${(error as Error).message}`);
  }
}

/** Puts both in place, to run from the folder `code`, and makes the folder that the pages go into. */
export function giveAgents(
  home: string,
  python: string,
  code: string,
  say: (line: string) => void,
): void {
  const pages = join(home, 'tailscale-share');
  const command = commandOf(home);
  const failed = 'is not in place for your agents';
  // The server of the pages answers with an error for as long as it is not there.
  attempt(pages, failed, say, () => mkdirSync(pages, { recursive: true, mode: 0o700 }));
  attempt(command, failed, say, () => {
    if (!isCommandOurs(command)) return;
    const word = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const program = `${word(python)} ${word(join(code, 'share/share_comments.py'))}`;
    mkdirSync(dirname(command), { recursive: true });
    // In one move: an agent may start it at any moment.
    place(command, `${HEAD}exec ${program} "$@"\n`, 0o755);
  });
  const from = join(code, 'share/skill');
  const linked = (path: string) =>
    say(
      `${path} is a link, so the guide to share-comments is not put behind it. Its files are in ${from}`,
    );
  for (const guide of guidesOf(home, linked)) {
    attempt(guide, failed, say, () => {
      if (!isGuideOurs(guide)) return;
      const files = filesIn(from);
      const before = putInto(guide);
      const above = before.above || !at(dirname(guide));
      mkdirSync(guide, { recursive: true });
      // First, and with what was there before: a run that is cut off leaves a folder of ours, and the
      // next one knows every file that it put there.
      place(join(guide, MARK), markOf([...new Set([...before.files, ...files])], above), 0o644);
      for (const file of files) {
        const path = wayTo(guide, file, true);
        if (!path) throw new Error(`${file} would be written through a link in it`);
        place(path, readFileSync(join(from, file)), 0o644);
      }
      takeFiles(
        guide,
        before.files.filter((file) => !files.includes(file)),
      );
      place(join(guide, MARK), markOf(files, above), 0o644);
    });
  }
}

/**
 * Takes both away again. The pages stay, and so does a file that somebody put beside the guide's.
 * `forNow`: a later run gives both back. A guide's folder that keeps such a file then keeps its mark
 * too, with no file named in it: without the mark the folder would be theirs, and get no guide again.
 * Answers whether it took the command or a file of a guide: false where nothing of the part's was there.
 */
export function takeFromAgents(home: string, say: (line: string) => void, forNow = false): boolean {
  const failed = 'is still there';
  const command = commandOf(home);
  let took = false;
  attempt(command, failed, say, () => {
    if (!at(command) || !isCommandOurs(command)) return;
    rmSync(command, { force: true });
    took = true;
  });
  for (const guide of guidesOf(home)) {
    attempt(guide, failed, say, () => {
      if (!at(guide) || !isGuideOurs(guide)) return;
      const { files, above } = putInto(guide);
      if (takeFiles(guide, files)) took = true;
      const skills = dirname(guide);
      if (readdirSync(guide).every((one) => one === MARK)) {
        // One that cannot go is left with nothing in it, and is still ours for the next run.
        rmSync(guide, { recursive: true });
        if (above && !readdirSync(skills).length) rmdirSync(skills);
      } else if (forNow) place(join(guide, MARK), markOf([], above), 0o644);
      else rmSync(join(guide, MARK), { force: true }); // what is left is theirs, and so is the folder now
    });
  }
  return took;
}
