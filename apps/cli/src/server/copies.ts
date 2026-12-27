import { CliError } from '../client.ts';
import { placeOf } from './bundle.ts';
import { must, type Run } from './docker.ts';
import type { Saved } from './settings.ts';
import type { BackupTarget } from './templates.ts';

// What pgBackRest holds: full copies of the database, and the stream of changes in pieces of 16 MB.
//
// Each restore begins a new line of the stream (a timeline) at the moment it went back to, and the
// server goes on there. The lines before it stay in the backup. So a moment is on the line that was
// written at that time, and not always on the newest, which may leave out what was saved by then. For
// the same reason the newest state there is may be on an older line: of a server that somebody went
// back to. The last change of each line tells, and what `restore --back` wrote down (Saved.lines).

export type Copy = {
  label: string;
  /** The pieces of the stream it began and ended in. */
  archive: { start: string };
  /** In seconds. */
  timestamp: { start: number; stop: number };
  /** Of the whole database, in bytes. */
  info?: { size: number };
};
export type Backup = {
  /** The oldest first. */
  copies: Copy[];
  /**
   * The names of the stream's pieces, the last one last: 8 characters for the line, 16 for the place.
   * The file that says where a line begins is here with the first 8 alone.
   */
  pieces: string[];
  /** When this was looked up. */
  at: number;
};
type Info = {
  backup: Copy[];
  repo?: { status: { code: number; message: string } }[];
}[];

export const lineOf = (piece: string) => Number.parseInt(piece.slice(0, 8), 16);
export const newestLine = ({ pieces }: Backup) => lineOf(pieces.at(-1) ?? '00000001');

/** The last piece of a line, or '' when it has none. */
export const endOf = ({ pieces }: Backup, line: number) =>
  pieces.findLast((piece) => lineOf(piece) === line) ?? '';

/** How many pieces there are up to this one, on whatever line. '' is none. */
export const piecesUpTo = (piece: string) =>
  Number.parseInt(piece.slice(8, 16) || '0', 16) * 256 +
  Number.parseInt(piece.slice(16) || '0', 16);

export async function lookAt(
  place: Parameters<typeof placeOf>[0],
  compose: Run,
  now: () => number,
): Promise<Backup> {
  const ask = (...args: string[]) => {
    const pgbackrest = ['--entrypoint', 'pgbackrest', 'postgres', '--stanza=onebrain'];
    return must(compose('run', '--rm', '--no-deps', '--no-TTY', ...pgbackrest, ...args));
  };
  const [stanza] = JSON.parse(await ask('--output=json', 'info')) as Info;
  // It ends well also when it could not look: the reason is in the answer, and no copy.
  const problem = stanza?.repo?.find(({ status }) => status.code === 99)?.status.message;
  if (problem !== undefined) {
    const [why = ''] = problem.split('\n');
    if (/^\[(Crypto|Format|Checksum)Error\]/.test(problem)) {
      throw new CliError(
        `The password in the recovery bundle does not open the backups in ${placeOf(place)}: they are another server's, or damaged. pgBackRest says: ${why}`,
      );
    }
    throw new CliError(
      place.kind === 'folder'
        ? `The backups in ${placeOf(place)} cannot be read. pgBackRest says: ${why}`
        : `The bucket ${place.bucket} cannot be reached from Docker. pgBackRest says: ${why}`,
    );
  }
  const copies = stanza?.backup ?? [];
  if (!copies.length) {
    throw new CliError(`There is no finished copy of the database in ${placeOf(place)}.`);
  }
  const files = await ask('--recurse', 'repo-ls', 'archive/onebrain');
  const pieces = files.match(/\b[0-9A-F]{24}(?=-)|\b[0-9A-F]{8}(?=\.history\b)/g) ?? [];
  return { copies, pieces: [...pieces].sort(), at: now() };
}

/**
 * The line that was written at a moment, and whether another was after that. A line is in the list
 * twice when a server went on with it after `restore --back`.
 */
export function lineAt(moment: number, backup: Backup, lines: Saved['lines']) {
  const newest = newestLine(backup);
  const began = [{ line: 1, since: 0 }, ...(lines ?? []).filter(({ line }) => line <= newest)];
  for (let line = 2; line <= newest; line++) {
    if (began.some((one) => one.line === line)) continue;
    // One that no recovery bundle knows of began before its first copy, and nobody can say when.
    const first = backup.copies.find(({ archive }) => lineOf(archive.start) === line);
    began.push({ line, since: first ? first.timestamp.start * 1000 : Number.MAX_VALUE });
  }
  began.sort((one, other) => one.since - other.since);
  const at = began.findLastIndex(({ since }) => since <= moment);
  return { line: began[at]?.line ?? 1, ended: at < began.length - 1 };
}

/** A line of the stream of changes, as the backup holds it. */
export type Line = {
  line: number;
  /** When its last change was. 0: it holds none of its own. Null: its pieces cannot be read. */
  end: number | null;
  /** Where in the stream that change is. Two places compare as text. */
  place: string;
  /**
   * Where this line left each one that it comes from, the first line first. `before`: when the first
   * change was that it left out, which Postgres notes only for a restore to a moment.
   */
  left: Map<number, { place: string; before: number | null }>;
};
const placeAt = (high = '', low = '') => high.padStart(8, '0') + low.padStart(8, '0');

// Prints the last change of each line, from the newest of its pieces that holds one, and the files
// that say where the lines begin.
const READ_LINES = `export TZ=UTC
cd "$(mktemp -d)"
get() { pgbackrest --stanza=onebrain repo-get "archive/onebrain/$1"; }
known=
for path in $(pgbackrest --stanza=onebrain --recurse repo-ls archive/onebrain | sort -r); do
  name=\${path##*/}
  case $name in
    ????????.history) get "$path" | sed "s/^/\${name%.history} /" ;;
    ????????????????????????-*)
      piece=\${name%%-*}
      line=\${piece%????????????????}
      if [ "$line" = "$known" ]; then continue; fi
      get "$path" | zstd -dcq >"$piece" || continue
      change=$(pg_waldump "$piece" 2>/dev/null | grep 'desc: COMMIT ' | tail -n 1)
      rm "$piece"
      if [ -n "$change" ]; then echo "$line $change"; known=$line; fi
      ;;
  esac
done`;

/** Every line in the backup and how far it goes. With one line alone there is nothing to look up. */
export async function readLines(backup: Backup, compose: Run): Promise<Line[]> {
  const all = [...new Set(backup.pieces.map(lineOf))];
  if (all.length < 2) return [];
  const sh = ['run', '--rm', '--no-deps', '--no-TTY', '--entrypoint', 'sh', 'postgres'];
  const said = (await must(compose(...sh, '-euc', READ_LINES))).split('\n');
  return all.map((line) => {
    const own = said.filter((one) => /^[0-9A-F]{8} /.test(one) && lineOf(one) === line);
    const found: Line = {
      line,
      end: endOf(backup, line).length === 8 ? 0 : null,
      place: '',
      left: new Map(),
    };
    for (const one of own) {
      const [, high, low, day = '', time = '', part] =
        / lsn: (\w+)\/(\w+), .* COMMIT (\S+) ([\d:]+)(?:\.(\d+))? UTC/.exec(one) ?? [];
      if (high) Object.assign(found, { end: after(day, time, part), place: placeAt(high, low) });
      const [, from, up, down, date, clock] =
        /^\w+ (\d+)\t(\w+)\/(\w+)\t(?:before (\S+) ([\d:]+)(?:\.\d+)?\+00$)?/.exec(one) ?? [];
      if (!from) continue;
      const before = date ? Date.parse(`${date}T${clock}Z`) : null;
      found.left.set(Number(from), { place: placeAt(up, down), before });
    }
    return found;
  });
}

/** The line of the server that was in use last: it saved something last, or was gone back to since. */
export function lastUsed(backup: Backup, lines: Saved['lines'], found: Line[]): number {
  const newest = newestLine(backup);
  const uses = [
    { line: 1, since: 0 },
    ...backup.copies.map(({ archive, timestamp }) => ({
      line: lineOf(archive.start),
      since: timestamp.stop * 1000,
    })),
    ...(lines ?? []).filter(({ line }) => line <= newest),
    ...found.map(({ line, end }) => ({ line, since: end ?? 0 })),
  ];
  return uses.reduce((last, one) => (one.since >= last.since ? one : last)).line;
}

/** The lines that hold something which this one does not: it left them before that, or never was on them. */
export function leftOut(line: number, found: Line[]): Line[] {
  const from = found.find((one) => one.line === line)?.left;
  return found.filter((one) => {
    if (one.line === line || one.end === 0) return false;
    return one.end === null || one.place >= (from?.get(one.line)?.place ?? '');
  });
}

/** What that is, of one of those lines, for a person to read. `taken` is the line that is restored. */
export function missing(one: Line, taken: number, found: Line[], lines: Saved['lines']): string {
  const name = `line ${one.line}`;
  if (one.end === null) return `${name}, which cannot be read`;
  const uses = [{ line: 1, since: 0 }, ...(lines ?? [])];
  const began = (line: number) => uses.find((use) => use.line === line)?.since;
  const way = [...(found.find(({ line }) => line === taken)?.left ?? [])];
  const at = way.findIndex(([line]) => line === one.line);
  const left = way[at]?.[1];
  // The restored line comes from this one, and holds all of it up to there.
  if (left?.before) {
    return `${name}: what was saved from ${inUtc(left.before)} to ${inUtc(one.end)}`;
  }
  if (left) {
    const next = way[at + 1]?.[0] ?? taken;
    const since = began(next);
    return `${name}: what was not in the backup yet when line ${next} began${since ? `, at ${inUtc(since)}` : ''}. It goes up to ${inUtc(one.end)}`;
  }
  // A restore always begins a new line, with a higher number. So a lower one after it is of `--back`.
  const last = uses.findLastIndex(({ line }) => line === one.line);
  const next = last < 0 ? undefined : uses[last + 1];
  const tried = next && next.line <= Math.max(...uses.slice(0, last + 1).map(({ line }) => line));
  const since = began(one.line);
  return `${name}${tried ? ', which was only tried, until restore --back left it' : ''}: what was saved there ${since ? `from ${inUtc(since)} to` : 'up to'} ${inUtc(one.end)}`;
}

/** What Postgres says of a change it cannot read, with the place of that change in the stream. */
const UNREADABLE =
  /LOG: +((?:invalid|incorrect|unexpected|out-of|record with|there is no) .*?\b(?:at|LSN) ([0-9A-F]+)\/([0-9A-F]+)\b.*)/g;

/**
 * What its log says of a change that is damaged, up to the piece `end`. After that piece Postgres
 * may find old files of its own in the way and complain of them too: that is how a whole stream ends.
 */
export function damageIn(log: string, end: string): string | null {
  for (const [, says = '', high = '', low = ''] of log.matchAll(UNREADABLE)) {
    const piece = (Number.parseInt(low, 16) >>> 24).toString(16);
    const place = `${high.padStart(8, '0')}${piece.padStart(8, '0').toUpperCase()}`;
    if (place <= end.slice(8)) return says;
  }
  return null;
}

/** The millisecond after a time that Postgres prints: --to takes no less. */
const after = (day: string, time: string, part = '') =>
  Date.parse(`${day}T${time}Z`) + Math.ceil(Number(part.padEnd(6, '0')) / 1000);

/** When the last change was that Postgres read, by its log. */
export function lastChangeIn(log: string): number | null {
  const found = [
    ...log.matchAll(/last completed transaction was at log time (\S+) ([\d:]+)(?:\.(\d+))?\+00\b/g),
  ].at(-1);
  if (!found) return null;
  const [, day = '', time = '', part] = found;
  return after(day, time, part);
}

/** 2026-12-25 10:15:03 UTC */
export const inUtc = (ms: number) =>
  `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
/** 2026-12-25 10:15:03.123 UTC, for a --to that leaves nothing out. */
export const exactly = (ms: number) =>
  `${new Date(ms).toISOString().slice(0, 23).replace('T', ' ')} UTC`;
export const timeOf = ({ timestamp }: Copy) => inUtc(timestamp.stop * 1000);
/** The first moment a copy can give. It ended within the second that pgBackRest names. */
export const firstOf = ({ timestamp }: Copy) => (timestamp.stop + 1) * 1000;

/**
 * What to restore a moment from (null: all there is) on this line: the copies that may lead there, the
 * best one first. pgBackRest refuses one of a line that this one does not come from.
 */
export function startFor(
  to: number | null,
  on: { line: number; ended: boolean },
  backup: Backup,
  place: BackupTarget,
) {
  const copies = backup.copies
    .filter(({ archive }) => lineOf(archive.start) <= on.line)
    .filter((copy) => to === null || firstOf(copy) <= to)
    .reverse();
  if (!copies.length) {
    const oldest = backup.copies[0] as Copy;
    throw new CliError(
      `The oldest copy in ${placeOf(place)} is of ${timeOf(oldest)}: --to cannot go further back than ${inUtc(firstOf(oldest))}.`,
    );
  }
  // Without a line pgBackRest has Postgres follow the newest one there is.
  const along = on.line === newestLine(backup) ? [] : [`--target-timeline=${on.line}`];
  return { ...on, copies, backup, along };
}
