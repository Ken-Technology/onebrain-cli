// What goes before any capture by this CLI on a machine: the folders the Python script was told to
// leave out stay left out, and what it sent goes on where it stopped. Both onebrain connect and
// onebrain capture on begin so.
import { sep } from 'node:path';
import type { HarnessFolder } from '../agents/folders.ts';
import { clients } from '../agents/index.ts';
import type { Begun } from '../capture/connection.ts';
import {
  type Adopted,
  adoptScriptState,
  scriptExcludedDirs,
  scriptRuns,
  type Team,
} from '../capture/from-script.ts';
import { realOf, setMark } from '../capture/private.ts';
import { CliError } from '../client.ts';
import { isShared } from '../commands/init.ts';
import { explain } from './key.ts';

const STOP_SCRIPT =
  process.platform === 'darwin'
    ? 'for job in onebrain-capture onebrain-capture-backfill; do launchctl bootout gui/$(id -u)/so.ken.$job; done'
    : 'systemctl --user disable --now onebrain-capture.timer; systemctl --user stop onebrain-capture.service onebrain-capture-backfill.service';

/** How many of one kind the report names: a machine may have 150 folders. */
export const NAMED = 3;
export const few = (all: string[]) =>
  all.length > NAMED
    ? `${all.slice(0, NAMED).join(', ')} and ${all.length - NAMED} more`
    : all.join(', ');

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const tilde = (home: string, path: string) =>
  path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;

/**
 * Marks the folders the Python script was told to leave out, before any capture could see them, and
 * answers all of them: a run that failed may have marked them and never said so.
 * `off`: why there can be no capture, when nobody can tell which folders those are.
 */
export function markLeftOut(home: string): { dirs: string[]; off: string | null } {
  const dirs: string[] = [];
  try {
    for (const dir of new Set(scriptExcludedDirs(home).map((one) => realOf(one) ?? one))) {
      setMark(home, dir, 'never');
      dirs.push(dir);
    }
    return { dirs, off: null };
  } catch (error) {
    return { dirs, off: explain(asCliError(error)) };
  }
}

export const saidLeftOut = (home: string, dirs: string[]) =>
  `Nothing is sent from ${few(dirs.map((dir) => tilde(home, dir)))}: the onebrain-capture script was told to leave that out, and onebrain private --never holds it back now.`;

/** ScriptStateUnreadable says in its own words what to do. */
const asCliError = (error: unknown) =>
  (error as { code?: unknown }).code === 'script_state_unreadable'
    ? new CliError((error as Error).message)
    : error;

/**
 * Why there can be no capture while the Python script is at work, or null. Asked before a connection
 * begins: what is said until the script stops is the script's to send.
 */
export const scriptAtWork = (): string | null =>
  scriptRuns()
    ? `The onebrain-capture script still sends this machine's sessions, and two captures would send each one twice. Stop it: ${STOP_SCRIPT}`
    : null;

export type TakenOver = { off: string | null; taken?: Adopted | undefined };

/** Takes over from the Python script, or says why this machine cannot capture yet. */
export function takeOver(home: string, team: Team): TakenOver {
  try {
    return { off: null, taken: adoptScriptState(home, team) ?? undefined };
  } catch (error) {
    const known = asCliError(error);
    if (known === error) throw error;
    return { off: explain(known) };
  }
}

/** What becomes of the sessions that are on this machine by now. */
export function saidWaiting(begun: Begun | null, { taken }: TakenOver): string[] {
  const lines: string[] = [];
  const opened = new Set(taken?.opened);
  const held = [...(begun?.held ?? [])].filter((session) => !opened.has(session)).length;
  if (begun) {
    const many = held > 0 ? ` That holds for ${count(held, 'session')}.` : '';
    const but =
      begun.rest > 0
        ? ` Only what ${count(begun.rest, 'session')} still had to send when this machine was last connected goes up.`
        : '';
    lines.push(`What was said before now on this machine is not sent.${many}${but}`);
  }
  if (taken?.elsewhere) {
    lines.push(
      `The onebrain-capture script sent to ${taken.elsewhere}: nothing from its time goes from here.`,
    );
  } else if (taken && taken.sessions > 0) {
    const { sessions, waiting } = taken;
    const go = sessions === 1 ? 'goes' : 'go';
    const rest =
      waiting > 0
        ? `${waiting} of them had something left to send, which goes up now`
        : 'none of them had anything left to send';
    lines.push(
      `${count(sessions, 'session')} of the onebrain-capture script ${go} on where it stopped: ${rest}.`,
    );
  }
  return lines;
}

/**
 * Which folders' sessions go to the team: what the person says now, else what the folder's own hook
 * says. One without a hook follows the others and the Python script: a machine that kept its sessions
 * private goes on so.
 */
export function sharing(
  home: string,
  hooked: HarnessFolder[],
  said: boolean | undefined,
  kept: boolean,
) {
  const hooks = hooked.map(({ client, env }) => clients[client].installedHook(home, env));
  const others = !kept && hooks.every((hook) => hook === null || isShared(hook));
  return new Map(
    hooked.map((folder, i) => {
      const own = hooks[i] ?? null;
      return [folder, said ?? (own === null ? others : isShared(own))];
    }),
  );
}

export const KEEP_TO_YOURSELF = 'To keep a folder to yourself, run onebrain private in it.';

/**
 * Said in place of "shared with your team" when the server names no folder for this person's
 * sessions. It answers the same whether there is none or they may not write it, and so does this.
 * Anyone who may make that folder, or let them write in it, ends it: it promises only today.
 */
export const NO_FOLDER = `Your sessions stay your own for now. Once there is a folder for them that you may write in, they are shared with your team. ${KEEP_TO_YOURSELF}`;
