import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { configDir } from '../config.ts';
import { type AtWork, atWorkWords, type HookAnswer, type HookCall, TOLD } from './hooks.ts';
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

/**
 * The file in a folder whose agent the server knows by another id than the folder's name: it came
 * here with /clear, a resume or a fork, or its own id was taken.
 */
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
 * The folder of the agent that a Claude Code process had in this session: under that name, or where
 * the pointer leads since a /clear. Not one of that name which another process keeps by now, and not
 * the pointer of another Claude Code that got the same process id.
 */
export function folderSince(home: string, session: string, claudePid = ''): string | null {
  const dir = mailDir(home, 'claude-code', session);
  const pointer = pointerOf(home, claudePid);
  const now = pointer ? pointed(home, pointer) : { dir: null, by: null };
  const isHere = dir !== null && existsSync(dir) && [null, now.by].includes(heldBy(dir));
  return isHere || now.by === null ? dir : now.dir;
}

/**
 * The folder that has this file by now, for a hook that waits: a /clear can give the folder another
 * name meanwhile. The one it knows when neither has it.
 */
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

/**
 * The introduction, as a message that is older than any other and wakes nobody. `atWork`: who else is
 * at work, which the hook that shows it looks at once more (withoutOwnTask).
 */
export const introduction = (to: string, words: string, atWork: AtWork[] = []): Mail => ({
  id: INTRO,
  to,
  agent: '',
  kind: 'notice',
  wake: false,
  show: words + atWorkWords(atWork),
  sentAt: new Date(0).toISOString(),
  ...(atWork.length > 0 ? { atWork } : {}),
});

/**
 * A session keeps its address over /clear, /resume and a fork (DEV-33730). Claude Code goes on with
 * a new session id there, and `onebrain mcp` beside it with the old one in its environment. The
 * hooks look for the folder of the new id. So the folder gets that name: here, which the hook calls,
 * and `onebrain mcp` when the hook could not. An address belongs to a folder, and goes where it goes.
 *
 *   what                        says                                      who writes it
 *   .<pid of Claude Code>       the id this Claude Code is in now, and    its `onebrain mcp`, once; from
 *     (the pointer)             the pid of its `onebrain mcp`             then on the hook, the id alone
 *   <id>/held                   the one `onebrain mcp` that keeps the     that one, and only while no
 *                               folder and its line                       other one that lives is in it
 *   <id>/session                what the server knows the agent by.       here, before the folder gets
 *                               Without it, the folder's name             another name, and `held`
 *   <id>/card.json              the address the server gave for that      `held`, after each answer
 *
 * ("`held`" as a writer: the process that file names.)
 *
 * Why no two sessions that run have one address: the server gives one address for each `session`,
 * and only who holds a folder registers it. Who takes hold of one looks at all others that are held
 * first: when one of them has the same `session`, it takes a new one (`claim` in line.ts). After
 * that only a folder's name changes, never what is in it, and one that is held is never moved or
 * emptied for another Claude Code.
 *
 * So `from` goes on as `to` when `by` keeps it or nobody does, and nobody else keeps `to`. Where
 * `to` is open in another window, nobody reads `from` any more: it has ended. Answers whether it
 * went. `point` writes the pointer. `intro` goes along as a message that waits: `onebrain mcp` gives it,
 * for an agent whose hook does not come to show its own.
 *
 * Sub-agents run in one Claude Code, and the folder may go with another one, or stay. So each
 * `onebrain mcp` fetches those of its own Claude Code (bringSubAgents in sub-agents.ts).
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
  // Before the folder has its new name: a hook that finds it there shows its own, and takes this one out
  // (moved). Added after, it came a second time where the hook was done between the two (DEV-36092).
  // When the hook moved the folder just now this writes nothing, and a full disk holds no move up.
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
 * What the SessionStart hook does after /clear, a resume, a fork and a compaction. The agent's
 * context has lost its introduction then, or has the one of another session: it gets it here, and
 * not as a message that waits, for which each tool call of a sub-agent would start Node.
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
