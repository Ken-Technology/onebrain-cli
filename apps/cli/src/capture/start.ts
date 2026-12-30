import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { endOfText, lastOf, sessionIn } from './place.ts';
import { readSession, replaceFile } from './state.ts';
import { liveFile, startsDir, type Target } from './target.ts';

/**
 * How a connection begins with a hook (connection.ts). A client gives a hook a second or two, and to list
 * 30,000 session files takes longer. So the hook notes how long the file of its own session is, and the
 * sender lists the others before it sends anything: what is in them by then stays here.
 *
 * One small file for each session, as hooks run side by side, and it is of the sign-in whose hook came last.
 */
export type Start = {
  /** As a session's state has it. It stays when the server says whose a key is, which the connection does not. */
  target: string;
  connection: string;
  client: string;
  path: string;
  /** How long its file was. Of one that will hold the text of another session: longer than any is. */
  size: number;
  /** The hash of the line that ends there (lastOf). */
  last?: string | undefined;
  /** Another connection it was noted for until then: what it said was said to that one. */
  other?: string | undefined;
};

const fileOf = (home: string, path: string) => join(startsDir(home), `${sessionIn(path)}.json`);

function read(file: string): Start | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Start;
  } catch {
    return null; // none, and it is never half written
  }
}

export const sessionStart = (home: string, path: string): Start | null => read(fileOf(home, path));

type SignIn = Pick<Target, 'id' | 'connection'>;
export const isOf = (start: Start | null, { id, connection }: SignIn): boolean =>
  start !== null && (start.target === id || start.connection === connection);

/** What is noted here, for one sign-in or for all. */
export function startsOf(home: string, signIn?: SignIn): Start[] {
  let names: string[] = [];
  try {
    names = readdirSync(startsDir(home));
  } catch {} // nearly always: there is none
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => read(join(startsDir(home), name)))
    .filter((one) => one !== null)
    .filter((one) => !signIn || isOf(one, signIn));
}

/**
 * Notes where a session starts for a connection that has not begun, unless that is noted. For one that goes
 * on, only where another sign-in did so before: what the session said until now was said to that one.
 * `isCopy`: its file will hold what another session said. `goesOn`: it is not a new one, or may not be.
 */
export function noteStart(
  home: string,
  signIn: SignIn,
  {
    client,
    path,
    isCopy,
    goesOn,
  }: Pick<Start, 'client' | 'path'> & Record<'isCopy' | 'goesOn', boolean>,
): void {
  const { id: target, connection } = signIn;
  if (!connection) return;
  const known = sessionStart(home, path);
  if (isOf(known, signIn)) return;
  if (!known && existsSync(liveFile(home, connection))) return;
  const file = statSync(path, { throwIfNoEntry: false });
  const isUnknown = isCopy || (file ? !file.isFile() : goesOn);
  let size = file?.size ?? 0;
  if (isUnknown) size = Number.MAX_SAFE_INTEGER;
  else if (client === 'cursor' && size > 0) size = endOfText(path, size);
  const last = isUnknown ? '' : lastOf(path, size);
  const before = known ?? readSession(home, path);
  const isSame = before?.target === target || before?.connection === connection;
  const other = (!isSame && before?.connection) || undefined;
  save(home, { target, connection, client, path, size, last, other });
}

function save(home: string, start: Start): void {
  const write = () => {
    mkdirSync(startsDir(home), { recursive: true, mode: 0o700 });
    replaceFile(fileOf(home, start.path), JSON.stringify(start));
  };
  try {
    write();
  } catch {
    write(); // a sender took the empty folder away just now
  }
}

/** These are held to by now. One that a hook noted anew meanwhile stays. */
export function dropStarts(home: string, starts: Start[]): void {
  for (const one of starts) {
    const isSame = JSON.stringify(sessionStart(home, one.path)) === JSON.stringify(one);
    if (isSame) rmSync(fileOf(home, one.path), { force: true });
  }
  try {
    rmdirSync(startsDir(home));
  } catch {} // there are others
}
