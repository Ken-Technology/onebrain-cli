import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { configDir } from '../config.ts';
import { type AtWork, atWorkWords } from './at-work.ts';
import { type HookAnswer, type HookCall, TOLD } from './hooks.ts';
import {
  agentsWithMail,
  dropMail,
  heldBy,
  isPlain,
  type Mail,
  mailDir,
  mendMail,
  named,
  nameOf,
  putMail,
  readCard,
  takeMail,
  writeWhole,
} from './mail.ts';
import { INTRO, leftBy, putBefore } from './show.ts';
import { STATE, TASK, wordsIn } from './wake.ts';

/** The server's id for a folder's agent when it is not the folder's name. */
export const SESSION = 'session';

/** What the server knows the agent of a folder by. */
export const keyOf = (dir: string): string => wordsIn(dir, SESSION) ?? basename(dir);

/** The file beside the session folders that says which folder a running Claude Code process uses. */
export const pointerOf = (home: string, claudePid: number | string): string | null =>
  /^\d+$/.test(String(claudePid))
    ? join(configDir(home), 'mail', 'claude-code', `.${claudePid}`)
    : null;

/** The folder a pointer names, and the `onebrain mcp` that wrote it, while that lives. */
export function pointed(home: string, pointer: string): { dir: string | null; by: number | null } {
  const [id = '', ...by] = (wordsIn(dirname(pointer), basename(pointer)) ?? '').split(' ');
  return { dir: mailDir(home, 'claude-code', id), by: named(by.join(' ')) };
}

/**
 * The folder a Claude Code's agent had in this session: under that name, or where the pointer leads
 * after /clear; not one another process keeps now, nor by the pointer of another Claude Code that got
 * the same pid.
 */
export function folderSince(home: string, session: string, claudePid = ''): string | null {
  const dir = mailDir(home, 'claude-code', session);
  const pointer = pointerOf(home, claudePid);
  const now = pointer ? pointed(home, pointer) : { dir: null, by: null };
  const isHere = dir !== null && existsSync(dir) && [null, now.by].includes(heldBy(dir));
  return isHere || now.by === null ? dir : now.dir;
}

/** The folder that has this file now: a /clear renames folders while a hook waits. */
export function folderWith(file: string, dir: string, claudePid: string | undefined): string {
  if (existsSync(join(dir, file))) return dir;
  // Read after that look: the pointer is written before the folder gets its new name.
  const [id = ''] = (wordsIn(dirname(dir), `.${claudePid}`) ?? '').split(' ');
  const now = join(dirname(dir), id);
  return isPlain(id) && existsSync(join(now, file)) ? now : dir;
}

/** Whole, so nobody reads half of it, and also over a file that is not ours to write. */
export const writePointer = (pointer: string, dir: string, by: number): void =>
  writeWhole(dirname(pointer), basename(pointer), `${basename(dir)} ${nameOf(by)}\n`);

/** The introduction as a message older than any, which wakes nobody. */
export const introduction = (to: string, words: string, atWork: AtWork[] = []): Mail => ({
  id: INTRO,
  to,
  agent: '',
  kind: 'notice',
  wake: false,
  show: words + atWorkWords(atWork),
  sentAt: new Date(0).toISOString(),
});

/**
 * A session keeps its address over /clear, resume and fork (DEV-33730): Claude Code takes a new
 * session id while `onebrain mcp` keeps the old one, so the folder gets the new name (here, called
 * by the hook, or by `onebrain mcp`). An address belongs to a folder.
 *
 * - .<claude pid> (pointer): the id that Claude Code is in now, and its `onebrain mcp` pid
 * - <id>/held: the one `onebrain mcp` keeping folder and line
 * - <id>/session: what the server knows the agent by; without it, the folder name
 * - <id>/card.json: the address the server gave
 *
 * No two running sessions share an address: the server gives one per `session`, only a holder
 * registers it, and whoever takes hold looks at all held folders first (`claim` in line.ts). After
 * that only folder names change, and a held one is never moved or emptied for another Claude Code.
 * So `from` goes on as `to` when `by` or nobody keeps it and nobody else keeps `to`; if `to` is
 * open elsewhere, `from` has ended. True: it went. `intro` goes along as a waiting message. Each
 * `onebrain mcp` fetches its own Claude Code's sub-agents (bringSubAgents).
 */
export function carry(
  from: string,
  to: string,
  by: number,
  point = () => {},
  intro?: Mail,
): boolean {
  const free = (dir: string) => [null, by].includes(heldBy(dir));
  const ours = existsSync(from) && free(from);
  if (!ours || !free(to)) {
    point();
    if (ours) writeFileSync(join(from, STATE), 'ended\n');
    return false;
  }
  if (existsSync(to)) {
    if (heldBy(to) === by) return false; // the hook was faster: this is the folder itself
    // From when this session ran before. Its introduction names the address it had then.
    mendMail(to, 0);
    for (const mail of takeMail(to, '', ({ id }) => id !== INTRO, [])) putMail(from, mail);
    // Its sub-agents ended with that run.
    for (const agent of agentsWithMail(to)) {
      if (agent === '') continue;
      for (const mail of takeMail(to, agent, undefined, []).map(leftBy))
        if (mail) putMail(from, mail);
    }
    dropMail(to);
  }
  if (!existsSync(join(from, SESSION))) writeWhole(from, SESSION, `${basename(from)}\n`);
  // Before the rename, so a hook finding the folder takes it (moved) and it is not shown twice
  // (DEV-36092). After a hook's own move this writes nothing, so a full disk holds no move up.
  if (intro) {
    try {
      putMail(from, intro, true);
    } catch {}
  }
  // In this order, and nothing between: `onebrain mcp` goes where the pointer says, and gives the
  // folder its name itself when we are killed here.
  point();
  renameSync(from, to);
  rmSync(join(to, TASK), { force: true }); // the next prompt sets it
  rmSync(join(to, TOLD), { force: true }); // its start words are gone with what it knew
  return true;
}

/**
 * The SessionStart hook after /clear, resume, fork or compaction: the introduction is given here,
 * not as a waiting message, for which each sub-agent tool call would start Node.
 */
export function moved(call: HookCall, home: string, claudePid: string | undefined): HookAnswer {
  const { event, dir, input } = call;
  const pointer = pointerOf(home, claudePid ?? '');
  const { dir: used, by } = pointer ? pointed(home, pointer) : { dir: null, by: null };
  // Left by an `onebrain mcp` that was killed, a pointer can be of another Claude Code: the system
  // gives a process id out again.
  if (!pointer || !used || by === null) return {};
  if (used === dir) {
    if (input.source !== 'compact') return {};
  } else {
    const point = () => writePointer(pointer, dir, by);
    try {
      if (!carry(used, dir, by, point)) return {};
    } catch (error) {
      // Its `onebrain mcp`, which goes where the pointer says, can be faster. Then the folder is here.
      if (heldBy(dir) !== by) {
        point(); // the other window took the folder along in the middle of it, say
        throw error;
      }
    }
  }
  const intro = wordsIn(dir, INTRO);
  if (!intro || !readCard(dir)) {
    rmSync(join(dir, TOLD), { force: true });
    return {}; // it has no address yet, and is told all once it has
  }
  const taken: string[] = [];
  takeMail(dir, '', ({ id }) => id === INTRO, taken); // it may still wait from before
  // It has its start words again, so its next prompt brings none (startOf in commands/mail.ts).
  try {
    writeFileSync(join(dir, TOLD), `${readCard(dir)?.orchestrator ?? ''}\n`, { mode: 0o600 });
  } catch {} // then it reads them twice
  return { ...putBefore(event, intro), taken };
}
