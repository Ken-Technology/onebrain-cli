import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseHookEvent } from '../agents/files.ts';
import { type ClientName, clients } from '../agents/index.ts';
import { handleHook, isShared, PRIVATE, SHARED } from '../commands/init.ts';
import { hasOthers, isOlder, notedAs } from './connection.ts';
import { desktopCaptures } from './desktop.ts';
import { whyPrivate } from './private.ts';
import { isOf, noteStart, sessionStart } from './start.ts';
import { readSession } from './state.ts';
import { isOff } from './switch.ts';
import { liveFile, type Target } from './target.ts';

/**
 * The session-start and prompt hooks note where a session starts (start.ts) for a sign-in that has
 * not begun here. A session that goes on under another sign-in is that one's from its first hook:
 * they note it as the sending hook does (handleHook), so all said until now stays here.
 */
export async function noteEarly(
  args: string[],
  input: string,
  io: Parameters<typeof handleHook>[1],
  target: Target,
  /** Starts the sender of a fork. A test gives its own. */
  startSender?: Parameters<typeof handleHook>[2],
): Promise<void> {
  const options = { hook: { type: 'string' } } as const;
  const name = parseArgs({ args, options, strict: false }).values.hook as ClientName;
  const client = clients[name];
  const session = client?.readHook(input);
  if (!session) return;
  const { cwd = io.cwd } = session;
  const path = notedAs(io, target, name, session.transcriptPath);
  if (isOf(sessionStart(io.home, path), target)) return; // at an earlier prompt
  const { inCursor, isFork, goesOn, folders } = parseHookEvent(input);
  // As in handleHook: Cursor runs Claude Code's hooks too, and the desktop app sends some sessions itself.
  if (name === 'claude-code' && inCursor) return;
  if (isOff(io.home) || desktopCaptures(io.home, name, () => null)) return;
  // Nothing sends sessions here: when something does, what is said now is from before that.
  const sends = client.installedHook(io.home, io.env);
  if (sends === null) return;
  const isPrivate = [cwd, ...folders].some((folder) => whyPrivate(folder, io.home) !== null);
  // Claude Code writes a forked or resumed session's file with the first prompt, as for a new one,
  // so all in it when the sender first sees it stays here. Codex says in the file what it forked.
  const mayGoOn = goesOn || (name === 'claude-code' && args[0] === 'recall');
  const known = readSession(io.home, path);
  // A build before 0.3.0 noted the key and no connection: by the key it is another sign-in's too.
  const isTheirs = known
    ? known.connection === undefined
      ? !isOlder(known, target)
      : Boolean(known.connection) && known.connection !== target.connection
    : hasOthers(io.home, target);
  if (isTheirs || !isPrivate) {
    noteStart(io.home, target, { client: name, path, isCopy: isFork, goesOn: mayGoOn });
  }
  // One that this sign-in took up again without a hook is noted as a start of it too, and so is a fork: its
  // file will start with the text of another session. Before the connection has begun its start says so.
  const isOurs = known?.target === target.id;
  const isBegun =
    Boolean(target.connection) && existsSync(liveFile(io.home, target.connection ?? ''));
  const isNewFork = isFork && !known && isBegun;
  if (!isTheirs && !(known?.taken && isOurs) && !isNewFork) return;
  const none = () => null;
  // A fork's sender starts now: only what its file holds when a sender first sees it counts as the other
  // session's, and on a machine only `onebrain init` set up, the next hook that starts one is the session's end.
  const flags = [name, isShared(sends) ? SHARED : PRIVATE];
  await handleHook(flags, io, isNewFork ? startSender : none, none, input);
}
