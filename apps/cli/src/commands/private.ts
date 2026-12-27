import { type Stats, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { clients } from '../agents/index.ts';
import { appSendsSessions } from '../capture/desktop.ts';
import {
  type Mark,
  readMarks,
  realOf,
  refusal,
  ruleOf,
  setMark,
  type Why,
  whyPrivate,
} from '../capture/private.ts';
import { readSessions, updateSession, waitingOf } from '../capture/state.ts';
import { passOver } from '../capture/sync.ts';
import { CliError, type Command, type Io } from '../client.ts';

const USAGE = `Usage: onebrain private [--never] [folder]
       onebrain private --off [folder]
       onebrain private --list`;

/** What holds for a folder from now on: by its own mark, or one above that covers it. */
function saysMarked(dir: string, { mark, by }: Why): string {
  if (mark !== 'never') {
    return `${dir} is private: what is learned or saved there from now on is only yours, also in a session that runs there now. What was sent before stays as it was.`;
  }
  const where = by === dir ? `${dir} is` : `${dir} is in ${by}, which is`;
  return `${where} marked --never: what is said there from now on is not sent, also in a session that runs there now, and saves from there are refused. The hooks ask One Brain nothing there either: no brief and no memories come by themselves, and only a search that you or an agent start goes out. What was sent before stays as it was.`;
}

function mark(io: Io, folder: string, wanted: Mark): number {
  let there: Stats | undefined;
  try {
    there = statSync(folder, { throwIfNoEntry: false });
  } catch {} // it may not be looked at
  const isFolder = there?.isDirectory() ?? false;
  // --never also takes one that is not there any more, or not yet: sessions that ran in it wait here,
  // or come later. By the path as it is given when nobody can tell where that leads.
  const dir = isFolder || (!there && wanted === 'never') ? (realOf(folder) ?? folder) : null;
  // Said, and not marked all the same: after a slip of the pen the folder that was meant is open.
  if (dir === null) throw new CliError(`There is no folder ${folder}: nothing was marked.`);
  setMark(io.home, dir, wanted);
  const why = whyPrivate(dir, io.home) as Why;
  if (why.mark === 'never') dropWaiting(io.home);
  io.stdout(`${saysMarked(dir, why)}\n`);
  if (!isFolder) {
    io.stderr(
      `${dir} is not there now. Look whether the path is right: the mark holds for it alone.\n`,
    );
  }
  if (appSendsSessions(io.home)) {
    io.stderr(
      'The One Brain desktop app sends sessions of this machine itself and does not know these marks yet: switch its session capture off.\n',
    );
  }
  const direct = Object.values(clients)
    .filter((client) => client.mcpUrl(io.home, io.env) !== null)
    .map(({ label }) => label);
  if (direct.length > 0) {
    io.stderr(
      `Not connected through onebrain mcp: ${direct.join(', ')}. What an agent saves there does not go by these marks.\n`,
    );
  }
  return 0;
}

/** Takes the sessions out of the queue that wait to be sent and may not be any more. */
function dropWaiting(home: string): void {
  for (const session of waitingOf(home, readSessions(home))) {
    const asked = ruleOf(home, session, { noted: true });
    if (asked.rule === 'never') {
      updateSession(home, session.path, { never: true, unclear: asked.unclear });
    }
  }
}

/**
 * Notes where each session is that may go on now that a --never mark is off: only what it says from
 * here on is sent. The sender finds that too, but not to the line in a transcript without times.
 */
function letGoOn(home: string): void {
  const sessions = readSessions(home);
  const waiting = new Set(waitingOf(home, sessions));
  for (const session of sessions) {
    if (!session.never && !waiting.has(session)) continue;
    const { rule, since } = ruleOf(home, session, { noted: true });
    if (rule === 'never' || since === null || since <= (session.held?.until ?? '')) continue;
    try {
      passOver(home, session.path, since);
    } catch {} // its transcript is gone, or may not be read: the sender asks again
  }
}

function unmark(io: Io, folder: string): number {
  const dir = realOf(folder) ?? folder;
  // Also by the path as it is given: a link may be there now where the marked folder was.
  const had = [...new Set([dir, folder])].map((one) => setMark(io.home, one, null));
  const wasMarked = had.some((one) => one !== undefined);
  if (had.includes('never')) letGoOn(io.home);
  const why = whyPrivate(dir, io.home);
  if (why) {
    const how = why.mark === 'never' ? 'still marked --never' : 'still private';
    io.stderr(`${dir} is ${how}, because of ${why.by}: that covers everything below it.\n`);
    return wasMarked ? 0 : 1;
  }
  if (!wasMarked) {
    io.stdout(`${dir} is not marked.\n`);
    return 0;
  }
  io.stdout(
    `${dir} is not private any more. ${had.includes('never') ? 'A session that goes on there is sent from now on, only for you, and nothing it said before is sent.' : 'What was saved there stays private, and so does a session that began there.'}\n`,
  );
  return 0;
}

export default {
  name: 'private',
  describe: `Keep what is learned in a folder to yourself\n\n${USAGE}

Marks a folder (default: the one you are in) and everything below it. Sessions there are captured
as private, and what an agent or you save from there is private too. With --never nothing from
there is captured or saved at all, also not once the mark is off again, and the hooks ask One Brain
nothing there: only a search that you or an agent start goes out. --never also takes a folder that is
not there any more, or not yet. A git worktree counts as its repository, and a folder that is renamed
keeps its mark. The marks are kept on this machine, not in the folder.`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        never: { type: 'boolean' },
        off: { type: 'boolean' },
        list: { type: 'boolean' },
      },
    });
    const flags = Object.values(values).filter(Boolean).length;
    if (flags > 1 || positionals.length > (values.list ? 0 : 1)) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const marks = readMarks(io.home);
    if (!marks) throw new CliError(refusal(whyPrivate(null, io.home) as Why));
    if (values.list) {
      const lines = [...marks.folders].sort().map(([dir, kind]) => `${kind.padEnd(7)}  ${dir}\n`);
      io.stdout(lines.join('') || 'No folder is marked.\n');
      return 0;
    }
    const folder = resolve(io.cwd, positionals[0] ?? '.');
    return values.off ? unmark(io, folder) : mark(io, folder, values.never ? 'never' : 'private');
  },
} satisfies Command;
