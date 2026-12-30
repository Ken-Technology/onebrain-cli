import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { CliError, type Io } from '../client.ts';
import {
  BUNDLE_FILE,
  openBundle,
  placeOf,
  privateKeyOf,
  type Recovery,
  readBundle,
  writeBundle,
} from './bundle.ts';
import {
  besides,
  type Copy,
  damageIn,
  endOf,
  exactly,
  firstOf,
  inUtc,
  isShared,
  lastChangeIn,
  lastUsed,
  leftOut,
  lineAt,
  lineOf,
  lookAt,
  missing,
  mustNotShare,
  newestLine,
  piecesUpTo,
  readLines,
  shared,
  startFor,
  timeOf,
} from './copies.ts';
import { serverDir } from './dir.ts';
import { composeIn, docker, lastLines, must, type Run } from './docker.ts';
import { type Found, lastLook } from './last-look.ts';
import { takeLock } from './lock.ts';
import { NOT_THERE, orchestration } from './orchestration.ts';
import { program } from './program.ts';
import { readSecrets } from './secrets.ts';
import {
  BACK,
  CONTROL,
  commandFor,
  containersHere,
  dataVolume,
  holdsServer,
  inVolume,
  lineIn,
  lookHere,
  makeVolume,
  mark,
  type Named,
  notItsFolder,
  olderData,
  removal,
  removeLeft,
  restoredAt,
  settingsIn,
  startAgain,
  stopRestoring,
  stopServer,
  switchTo,
} from './servers.ts';
import {
  type Ask,
  makePlan,
  openPart,
  readS3,
  readSecret,
  type Saved,
  SETTINGS_FILE,
} from './settings.ts';
import { stopper } from './stop.ts';
import { HTTPS, leaveTailnet, stillOpen } from './tailnet.ts';
import {
  type BackupTarget,
  DATA_VOLUME,
  imagesOf,
  onTailnet,
  PGVOLUME,
  REPOSITORY,
  renderBackup,
  unfinished,
} from './templates.ts';
import {
  AGAIN,
  type Around,
  addressOf,
  checkMachine,
  filesOf,
  inGB,
  type Machine,
  notOnWindows,
  pullImage,
  pullImages,
  type Step,
  startServices,
  stepper,
  up,
  waitFor,
  waitForModel,
} from './up.ts';
import { type Files, writeServer } from './write.ts';

// `onebrain server restore`: a server from its backups and its recovery key. It is made in places of
// its own, beside a server that is here, and its last step has this machine run it (servers.ts). So
// nothing has to be undone when it fails or is cut off: the old server was only stopped, and starts
// again. `--back` is the same step the other way.
//
// A restored Postgres starts a line of its own in the stream of changes, and the next restore follows
// the newest line. So it sends nothing to the backup before that step: with the line of a restore
// that failed in there, what the old server wrote after it would be lost to the next. Nor does it
// come to that step while another server still writes there.

const FLAGS = {
  dir: { type: 'string' },
  from: { type: 'string' },
  'recovery-key': { type: 'string' },
  to: { type: 'string' },
  line: { type: 'string' },
  replace: { type: 'boolean' },
  back: { type: 'boolean' },
  's3-endpoint': { type: 'string' },
  's3-region': { type: 'string' },
  's3-key-id': { type: 'string' },
  's3-secret': { type: 'string' },
  'server-image': { type: 'string' },
  'postgres-image': { type: 'string' },
} as const satisfies ParseArgsOptionsConfig;

/** compose.yml until the restore is finished. */
const RESTORE_FILE = 'restore.yml';

const usageError = (message: string) => new CliError(message, 2);

const postgresTime = (ms: number) =>
  new Date(ms).toISOString().replace('T', ' ').replace('Z', '+00');

/** --to in milliseconds. Without a zone it is UTC, as every time these commands print. */
export function readMoment(value: string | undefined, now: number): number | null {
  if (value === undefined) return null;
  const [, day, time, zone = 'Z'] =
    /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?) ?(Z|UTC|[+-]\d\d:\d\d)?$/.exec(
      value.trim(),
    ) ?? [];
  const ms = Date.parse(`${day}T${time}${zone === 'UTC' ? 'Z' : zone}`);
  if (Number.isNaN(ms)) {
    throw usageError('--to is a time like "2026-12-25 10:15" (UTC) or 2026-12-25T10:15:00+01:00.');
  }
  // JavaScript takes the 31st of November for the 1st of December.
  if (!inUtc(Date.parse(`${day}T00:00Z`)).startsWith(day as string)) {
    throw usageError(`--to: there is no day ${day}.`);
  }
  if (ms > now) throw usageError(`--to is in the future: ${inUtc(ms)}.`);
  return ms;
}

/** Where --from points. Checked before anything is asked of it. */
async function readPlace(
  from: string,
  flags: Parameters<typeof readS3>[1],
  io: Io,
  ask: Ask | null,
): Promise<BackupTarget> {
  const bucket = /^s3:\/\/([^/]*)\/?$/.exec(from)?.[1];
  if (bucket === undefined && from.startsWith('s3:')) {
    throw usageError('--from takes a whole bucket: s3://bucket.');
  }
  const place: BackupTarget =
    bucket === undefined
      ? { kind: 'folder', path: resolve(io.cwd, from.replace(/^~(?=\/)/, io.home)) }
      : await readS3(bucket, flags, io, ask, null, io.env);
  renderBackup(place);
  return place;
}

// The API starts after this, so no session, no link and no board's sign-in of the old server ever
// works on this one. The board's tables are asked for first: a server image from before them has none.
const END_SESSIONS = `begin;
update web_sessions set revoked_at = now() where revoked_at is null;
delete from web_session_credentials;
update invites set revoked_at = now() where used_at is null and revoked_at is null;
do 'begin
  if to_regclass(''public.board_sign_ins'') is not null then
    delete from board_sign_ins;
    delete from board_codes;
  end if;
end';
commit;`;

// Where the stream was read to: the time of its last change, and the piece that change ended in. One
// byte back, as the end of a piece counts as the start of the next.
const REACHED = `select pg_is_in_recovery(),
  coalesce(ceil(extract(epoch from pg_last_xact_replay_timestamp()) * 1000)::bigint, 0),
  case when not pg_is_in_recovery() then pg_walfile_name(pg_last_wal_replay_lsn() - 1) end`;

const NO_SPACE = /no space left on device/i;
/** One piece of the stream. */
const PIECE = 16 * 1024 ** 2;

const stoppedAt = (control: string) =>
  Date.parse(`${/^Time of latest checkpoint: +(.+)$/m.exec(control)?.[1]} UTC`);
/** The same for a server and what is restored from its backups, whatever line they are on. */
const databaseIn = (control: string) => /^Database system identifier: +(\d+)$/m.exec(control)?.[1];

type Given = ReturnType<typeof read> & { from: string };
const read = (args: string[]) => parseArgs({ args, options: FLAGS }).values;

/** onebrain server restore, with the last look at the tailnet that every command of the server has. */
export const restore = (args: string[], io: Io, around: Around): Promise<number> =>
  lastLook(args, io, around, (found) => restoreFrom(args, io, around, found));

/** `forLook` hears which server this machine runs, each time the run knows it anew: the last look goes by it. */
async function restoreFrom(
  args: string[],
  io: Io,
  around: Around,
  forLook: Found,
): Promise<number> {
  const flags = read(args);
  notOnWindows(around);
  if (flags.back) return goBack(flags.dir, io, around, forLook);
  if (!flags.from) throw usageError('Give --from <folder | s3://bucket>: where the backups are.');
  if (!flags['recovery-key'])
    throw usageError('Give --recovery-key <file>, or - for standard input.');
  if (flags['recovery-key'] === '-' && flags['s3-secret'] === '-') {
    throw usageError('Only one key can come from standard input.');
  }
  if (Boolean(flags['server-image']) !== Boolean(flags['postgres-image'])) {
    throw usageError('Give both --server-image and --postgres-image.');
  }
  if (flags.line !== undefined && !/^[1-9]\d{0,8}$/.test(flags.line)) {
    throw usageError('--line is a number that an earlier restore named, like 2.');
  }
  const to = readMoment(flags.to, around.now());
  const run = docker(io.env, { alone: true });
  const stop = stopper((line) => io.stderr(`${line}\n`));
  const lock = await takeLock(run, serverDir(io.home, flags.dir));
  try {
    return await rebuild({ ...flags, from: flags.from }, to, run, stop, io, around, forLook);
  } finally {
    stop.end();
    await lock.release();
  }
}

async function rebuild(
  flags: Given,
  to: number | null,
  run: Run,
  stop: ReturnType<typeof stopper>,
  io: Io,
  real: Around,
  forLook: Found,
): Promise<number> {
  const { signal } = stop;
  const around: Around = {
    ...real,
    sleep: async (ms) => {
      await real.sleep(ms, signal).catch(() => {});
      signal.throwIfAborted();
    },
  };
  const dir = serverDir(io.home, flags.dir);
  const name = restoredAt(around.now());
  const files = join(dir, name);
  /** The commands that may take long: these end when the run is stopped, the others come to their end. */
  const long = docker(io.env, { alone: true, stop: signal });
  /** The restored server until it is finished: a project of its own. */
  const own = composeIn(files, run, RESTORE_FILE);
  const longOwn = composeIn(files, long, RESTORE_FILE);
  const say = (line: string) => io.stdout(`${line}\n`);
  const steps = (compose: Run): Step => {
    const told = stepper(say, compose, '');
    return (line, services, work) =>
      told(line, services, () => {
        signal.throwIfAborted();
        return work();
      });
  };
  const step = steps(own);
  const command = (what: string) => commandFor(what, files, io.home);

  if (holdsServer(dir) && !flags.replace) {
    throw new CliError(
      `${dir} holds a One Brain server already. With --replace the restored one runs in its place, and nothing of it is changed or deleted. Or name another folder with --dir.`,
    );
  }
  const place = await readPlace(flags.from, flags, io, around.ask);
  const recoveryKey = privateKeyOf(
    await readSecret('recovery-key', flags['recovery-key'] ?? '', io),
  );
  const images =
    flags['server-image'] && flags['postgres-image']
      ? { server: flags['server-image'], postgres: flags['postgres-image'] }
      : null;
  const all: Recovery = await step(
    `Opening the recovery bundle in ${placeOf(place)}`,
    [],
    async () => {
      const opened = openBundle(await readBundle(place, around), recoveryKey, placeOf(place));
      const { settings, saved, secrets } = opened;
      const here = { ...(images && { images }), data: name };
      // Not `at`: nothing of the restored server is on the tailnet of this machine yet.
      const { owner, image } = saved.orchestration ?? {};
      const part = owner && { orchestration: { owner, ...(image && { image }) } };
      return {
        secrets,
        settings: { ...settings, ...here, backup: place },
        saved: { ...saved, ...here, ...part, backup: openPart(place), ready: true },
      };
    },
  );
  const { saved } = all;
  const image = imagesOf(saved).postgres;

  // The server that is here, by what Docker has of it.
  const { folder, runs } = await containersHere(run);
  /** The folder of the server that runs, to start it again when this fails. */
  const ran = runs ? folder : null;
  // Postgres gets its share of this machine, whatever the lost one had.
  all.settings.memory = await step('Checking Docker, memory and disk', [], () =>
    checkMachine(
      run,
      { first: ran === null && !holdsServer(dir), hosted: saved.embeddings !== undefined },
      around,
    ),
  );
  const rendered = filesOf(all);
  const compose = (rendered['compose.yml'] as Files[string]).content;

  const inside = (script: string, ...args: string[]) => inVolume(run, image, script, ...args);
  /** Runs a command beside the running Postgres, as its own user: pgBackRest and psql refuse root. */
  const asPostgres = (...words: string[]) =>
    longOwn('exec', '--no-TTY', '--user', 'postgres', 'postgres', ...words);

  /** The server that is here, and what this run did: a failure has to look at both. */
  const old: Pick<Named, 'former'> = {};
  const did = {
    makeVolume: false,
    mark: false,
    /** `leavePart`: the part was told to leave the tailnet and to stop. `stopPart`: it is on this machine. */
    leavePart: false,
    stopPart: false,
    stop: false,
    fillDisk: false,
  };
  /** The address of the server that is here, once this run took it off its tailnet. */
  let off: string | null = null;
  // What the tailnet has of the part, the folders of the servers here say, as for each server itself.
  // The folder of the server that runs comes first, as for the server's own address below: its note
  // says whose the part's addresses are, and they are off before a folder without one is asked.
  const part = orchestration(
    run,
    io,
    around,
    () => [folder, old.former?.files, dir],
    undefined,
    (line) => say(`  ${line}`),
  );
  const free = async () => Number(await inside('df -B1 --output=avail . | tail -n 1'));
  /** The databases that the server which is here, or will be, does not need: what makes room. */
  let used: string[] = [];
  const older = async () => {
    const some = await olderData(run, image, used);
    return some && `\n${some}`;
  };
  let upTo = 0;
  /** What the backup holds beside the line that is restored, and what of it is not in that one. */
  let others: { line: number; what: string }[] = [];
  /** What Postgres says of the damaged change that the stream ended at. */
  let damage: string | null = null;

  stop.listen(); // not before: nobody would end a wait for an answer or for standard input
  try {
    await step('Looking at what this machine holds', [], async () => {
      await pullImage(long, image, saved);
      if ((await dataVolume(run)) === null) {
        did.makeVolume = true;
        await makeVolume(run, image);
      }
      const { named, held, left } = await lookHere(run, dir, { alone: true, image });
      const at = folder ?? [dir, serverDir(io.home)].find(holdsServer);
      const { files: was, data } = named ?? { files: at ?? serverDir(io.home), data: 'pgdata' };
      // The server that is here, until the restored one has its place: the last look goes by it,
      // also when this run ends at the next line.
      if (held) forLook.dir = was;
      if (held && !flags.replace) {
        throw new CliError(
          `This machine holds the data of a One Brain server already, in the volume ${DATA_VOLUME}. With --replace the restored one runs in its place, and nothing of it is changed or deleted.`,
        );
      }
      // The way back to it needs its files. With --dir a person goes on without them: they may be lost.
      if (held && !named && !at && flags.dir === undefined) {
        throw new CliError(
          `${notItsFolder(dir)} If that folder is lost, name a new one with --dir, for the restored server.`,
        );
      }
      if (held) old.former = { files: was, data };
      used = [data, named?.former?.data ?? data];
      for (const problem of await removeLeft(run, image, left)) {
        say(`  An earlier restore that did not finish is still there, in nobody's way. ${problem}`);
      }
      did.mark = true;
      await mark(run, image, name, { files, data: name, ...old });
    });
    await step(`Writing the server's files to ${files}`, [], async () => {
      const content = unfinished(compose);
      writeServer(files, { ...rendered, [RESTORE_FILE]: { content, secret: false } });
    });
    const which = saved.images?.server ?? `version ${saved.version}`;
    await step(`Getting the images of ${which}`, [], () => pullImages(longOwn, saved));

    const start = await step('Looking at the backup', [], async () => {
      if (place.kind === 'folder') {
        // A folder that was copied here belongs to whoever copied it. The bundle was in it, so it is
        // a backup. The next try reads the bundle too: root may change only modes of what is its own.
        const give = `cd ${REPOSITORY}
chown root . ${BUNDLE_FILE}
chmod go+x .
chmod go+r ${BUNDLE_FILE}
chown -R postgres:postgres .`;
        await must(own('run', '--rm', '--no-deps', '--no-TTY', 'prepare', give));
      }
      const backup = await lookAt(place, own, around.now);
      let on = { line: Number(flags.line), ended: false };
      if (flags.line) {
        const all = [...new Set([1, ...backup.pieces.map(lineOf)])];
        if (!all.includes(on.line)) {
          throw new CliError(
            `There is no line ${on.line} in ${placeOf(place)}. It holds ${all.join(', ')}.`,
          );
        }
      } else {
        const lines = await readLines(backup, own);
        if (to === null) on.line = lastUsed(backup, saved.lines, lines);
        else on = lineAt(to, backup, saved.lines);
        const beside =
          to === null ? leftOut(on.line, lines) : besides(on.line, to, backup, saved.lines, lines);
        others = beside.map((one) => ({
          line: one.line,
          what: missing(one, on.line, lines, saved.lines),
        }));
      }
      if (others.length) {
        say(
          to === null
            ? `  The backup holds more than one line of changes, as each restore begins a new one. This takes line ${on.line}, of the server that was in use last. Not in it:`
            : `  More than one server wrote into this backup at the same time. This takes line ${on.line}, of the one that began last before the time of --to. Not in it:`,
        );
        for (const { line, what } of others) say(`    ${what}. To take that one: --line ${line}`);
      }
      const found = startFor(to, on, backup, place);
      // As much as the weekly test of the backup asks for: the database and a tenth.
      const needs = ((found.copies[0] as Copy).info?.size ?? 0) * 1.1;
      const has = await free();
      if (has < needs) {
        throw new CliError(
          `The disk is too full: the restored database takes ${inGB(needs)}${old.former ? ' beside the one that is here' : ''}, and ${inGB(has)} is free where Docker keeps its volumes. Make room, then run this again.${await older()}`,
        );
      }
      return found;
    });

    // Only ever what this run made.
    const clear = () => inside('rm -rf "$1"', name);
    let next = 0;
    let broken: CliError | null = null;
    /** Takes the copy before it, but only once. The stream goes on from there, so nothing is lost. */
    const isBroken = (copy: Copy, why: string) => {
      const told = new CliError(
        `The copy of ${timeOf(copy)} is broken or cannot be read: ${why}${broken ? '\nThe one after it was broken too. Take one from before them: --to with an earlier time.' : ''}`,
      );
      if (broken) throw told;
      broken = told;
      say(`  ${told.message}`);
    };
    /** Restores the next copy that can be, and answers it. */
    const takeCopy = async (): Promise<Copy> => {
      const target =
        to === null
          ? start.along
          : [
              `--target-timeline=${start.line}`,
              ...['--type=time', `--target=${postgresTime(to)}`, '--target-action=promote'],
            ];
      for (let copy = start.copies[next]; copy; copy = start.copies[next]) {
        if (next++ > 0) await clear();
        if (broken) say(`  Taking the one before it, of ${timeOf(copy)}`);
        try {
          // Not without its mark: it may be a command of a run that was cut off.
          const script = `cd ${PGVOLUME}
[ -e "$0.next" ]
mkdir -p -m 700 "$0"
exec pgbackrest "$@" restore`;
          await must(
            longOwn(
              ...['run', '--rm', '--no-deps', '--no-TTY', '--entrypoint', 'sh', 'postgres'],
              ...['-euc', script, name, '--stanza=onebrain', `--set=${copy.label}`, ...target],
            ),
          );
          upTo = firstOf(copy);
          return copy;
        } catch (error) {
          signal.throwIfAborted();
          const { message } = error as Error;
          // pgBackRest does not always say why it could not write.
          did.fillDisk = NO_SPACE.test(message) || (await free()) < PIECE;
          if (did.fillDisk) throw error;
          const why = /ERROR: (.+)/.exec(message)?.[1] ?? message;
          // Whole, but made after the moment that this line left the copy's own at.
          if (!why.startsWith('[058]')) isBroken(copy, why);
        }
      }
      throw (
        broken ??
        new CliError(
          `No copy in ${placeOf(place)} leads to ${to === null ? 'the end of the stream of changes' : 'the time of --to'}: they are all of times that a restore went back past. Name another moment with --to.`,
        )
      );
    };
    let copy = await step('Restoring the database', [], takeCopy);

    /** What `up` put on the tailnet for the servers of these folders leaves it, as each folder says. */
    const leaveTailnets = async (...folders: (string | null | undefined)[]) => {
      for (const here of new Set(folders)) {
        if (here) off = (await leaveTailnet(io.env, here, (line) => say(`  ${line}`))) ?? off;
      }
    };
    /** The part leaves the tailnet first, as the folders say, and stops: before the server it asks. */
    const stopPart = async () => {
      did.leavePart = true;
      did.stopPart = part.isHere();
      const { off: its } = await part.stop();
      if (its.length)
        say(`  Took ${its.join(' and ')} of the orchestration part off your tailnet.`);
    };
    if (old.former || folder) {
      // As late as can be: two servers must not write one stream, and what this one saves counts too.
      await step('Stopping the server that is here', [], async () => {
        // First, and not at all when Tailscale refuses: its port may be the next server's API.
        await stopPart();
        await leaveTailnets(folder, old.former?.files, dir);
        did.stop = true;
        await stopServer(run);
        start.backup = await lookAt(place, own, around.now); // it sent its last changes as it stopped
      });
    } else {
      // No server is here. The folder may still hold the files of one whose containers and data were
      // removed by hand: its address would lead to the server that comes, and the part asks that one.
      await stopPart();
      await leaveTailnets(dir);
    }

    let piece = '';
    let began = 0;
    await step('Reading the stream of changes', ['postgres'], async () => {
      const log = async () => {
        const tail = await own('logs', '--no-color', '--tail', '200', 'postgres');
        return tail.stdout + tail.stderr;
      };
      const readStream = async () => {
        await must(own('up', '--detach', 'postgres'));
        const machine: Machine = { run, compose: own, around };
        // However long it takes: Postgres reads up to a day of changes here.
        await waitFor('postgres', Number.POSITIVE_INFINITY, machine, async () => {
          const psql = ['psql', '-XAtq', '-d', 'onebrain', '-c', REACHED];
          const { code, stdout } = await asPostgres(...psql);
          const [recovering, time, last = ''] = stdout.trim().split('|');
          if (code !== 0 || recovering !== 'f') return false;
          // Only the Postgres that read the stream knows how far it came.
          if (!last) {
            throw new CliError(
              'Postgres was started again after it had read the stream of changes, as it is when Docker starts again. How far it came cannot be told any more. Run this again.',
            );
          }
          upTo = Math.max(Number(time), upTo); // none: nothing changed since the copy
          piece = last;
          began = around.now();
          return true;
        });
      };
      const NEEDS_MORE = /WAL ends before end of online backup/;
      let toItsEnd = to === null;
      for (let done = false; !done; ) {
        try {
          await readStream();
          done = true;
        } catch (error) {
          const said = await log();
          // The next start has a log, and a count of its restarts, of its own.
          if (NEEDS_MORE.test(said)) {
            await stopRestoring(run);
            isBroken(copy, 'a piece of the stream of changes that it needs is missing or broken.');
            copy = await takeCopy();
            continue;
          }
          if (!/recovery ended before configured recovery target/.test(said)) throw error;
          const end = Math.max(lastChangeIn(said) ?? 0, upTo);
          // Nothing was saved between the last change of this line and that moment, and then a
          // restore began the next line. So all of this one is what the server held.
          toItsEnd = (to ?? 0) > end;
          if (toItsEnd && !start.ended) {
            throw new CliError(
              `The backup ends before the time of --to, or breaks off there. The last moment in it is this one: --to "${exactly(end)}".`,
            );
          }
          await stopRestoring(run);
          const target = '/^recovery_target_\\(time\\|action\\) /d';
          await inside(`sed -i '${target}' "$1/postgresql.auto.conf"`, name);
        }
      }
      if (!toItsEnd) return;
      // Postgres takes a piece it cannot get for the end of the stream, and says nothing. The first
      // 8 characters are the line, which is a new one now.
      const end = endOf(start.backup, start.line);
      if (piece.slice(8) < end.slice(8)) {
        throw new CliError(
          `The stream of changes breaks off at ${inUtc(upTo)}, before its end: the next piece is missing or broken, or the backup did not answer. Run this again, and if it says the same, take what comes before: --to "${exactly(upTo)}".`,
        );
      }
      // In the last piece there is nothing after the damage to go back for, so the restore goes on.
      damage = damageIn(await log(), end);
      if (damage) {
        io.stderr(
          `The last piece of the stream of changes is damaged and could not be read to its end. The data goes up to ${inUtc(upTo)}. Postgres says: ${damage}\n`,
        );
      }
    });
    const { former } = old;
    if (to === null && former) {
      await step('Looking whether the backup has all that the server here holds', [], async () => {
        const here = await inside(CONTROL, former.data);
        // It stopped just now, so what it had to send ends before the piece of its last checkpoint.
        const [, last] = /REDO WAL file: +([0-9A-F]{24})$/m.exec(here) ?? [];
        if (!last || databaseIn(here) !== databaseIn(await inside(CONTROL, name))) return;
        if (piecesUpTo(endOf(start.backup, lineOf(last))) >= piecesUpTo(last) - 1) return;
        throw new CliError(
          `The backup ends at ${inUtc(upTo)}, and the server that is here holds what was saved after that, up to ${inUtc(stoppedAt(here))}. Its changes did not reach ${placeOf(place)}, or that is an older copy of its backups. See how its backup goes: ${commandFor('status', former.files, io.home)}\nTo restore without what is missing there: --to "${exactly(upTo)}"`,
        );
      });
    }
    await step('Preparing the database', [], () =>
      must(own('run', '--rm', '--no-deps', '--no-TTY', 'migrate')),
    );
    await step('Ending the open web sessions and unused links', [], () => {
      const psql = ['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-d', 'onebrain', '-c', END_SESSIONS];
      return must(asPostgres(...psql));
    });
    await step('Looking whether another server still writes into the backup', [], async () => {
      const look = () => lookAt(place, own, around.now);
      if (await isShared(start.backup, look, say, around)) throw shared(place);
    });
    // Before the first change goes into the backup: from then on --to must know this line.
    const line = lineOf(piece);
    const before = (saved.lines ?? []).filter((one) => one.line < line);
    saved.lines = [...before, { line, since: began }];
    await step('Putting the recovery bundle beside the backups', [], () =>
      writeBundle(all, own, around),
    );
    await step('Making it the server of this machine', [], async () => {
      writeServer(files, filesOf(all));
      await stopRestoring(run); // no second Postgres is ever on its data
      rmSync(join(files, RESTORE_FILE));
      signal.throwIfAborted();
      await switchTo(run, image, name);
    });
    forLook.dir = files;
  } catch (error) {
    const { message } = error as Error;
    const { former } = old;
    const start = former && commandFor('up', former.files, io.home);
    let taken = false;
    try {
      // Docker may have done the last step and failed to say so. After this look it cannot any more.
      if (did.mark) {
        taken = (await lookHere(run, dir, { alone: true, image })).named?.data === name;
      }
      if (taken) forLook.dir = files;
    } catch {
      throw new CliError(
        `${message}\n\nDocker does not answer any more, so everything is left as it is. Once it does, ${start ? `start the server that was here, which is whole: ${start}` : 'run this again.'}`,
      );
    }
    if (!taken) {
      const said = [message, '', 'Nothing was restored, and everything is as it was before.'];
      const full = did.fillDisk || NO_SPACE.test(message);
      if (full) said[1] = 'The disk is full. Make room, then run this again.\n';
      if (former && !ran)
        said.push(`The server that was here is stopped, as it was. Start it: ${start}`);
      const problems: string[] = [];
      const attempt = (work: Promise<unknown>, all = problems) =>
        work.catch((problem: Error) => void all.push(problem.message));
      if (ran && did.stop) {
        // First: what this run made is in nobody's way, and may take long to remove.
        await attempt(stopRestoring(run));
        await attempt(startAgain(run, ran, io.home), said);
      }
      if (ran && off) {
        said.push(
          `https://${off} is off your tailnet. ${commandFor('up', ran, io.home)} puts it back.`,
        );
      }
      if (did.leavePart) {
        // The server that was here is back. The part that this run stopped is not, and what of it left
        // the tailnet stays off: so not everything is as it was, and the lines below say what is not.
        const up = commandFor('up', former?.files ?? dir, io.home);
        const stopped = part.stoppedBy(up);
        const where = await part.where(`. ${up} puts it back.`).catch(() => '');
        if (stopped || where.includes(NOT_THERE)) {
          said[2] =
            'Nothing was restored, and everything but the orchestration part is as it was before.';
        }
        if (stopped) said.push(stopped);
        if (where) said.push(where.trimStart());
      }
      if (did.mark) {
        const mine = removeLeft(run, image, [{ files, data: name }]);
        await attempt(mine.then((some) => problems.push(...some)));
      }
      // Not while something of it is left: the mark of that is in there.
      if (did.makeVolume && !problems.length) await attempt(must(run('volume', 'rm', DATA_VOLUME)));
      if (!(error instanceof CliError)) throw error;
      if (problems.length) {
        said.push(
          `What this run made could not all be removed. It is in nobody's way, and the next restore removes it: ${problems.join('\n')}`,
        );
      }
      if (full) said.push(await older()); // last: the old server runs again by now
      throw new CliError(said.join('\n').trimEnd());
    }
  }

  // From here on this is the server of this machine, and it writes into the backup.
  const finished = composeIn(files, run);
  const { former } = old;
  const wayBack = former
    ? `\nOr go back to the one that was here: ${command('restore --back')}`
    : '';
  try {
    const last = steps(finished);
    await last('Starting Postgres', ['postgres'], () =>
      must(finished('up', '--detach', '--wait', 'postgres')),
    );
    const machine: Machine = { run, compose: finished, around };
    await startServices(last, saved, machine);
    await waitForModel(last, saved, machine);
  } catch (error) {
    await finished('down');
    if (!(error instanceof CliError)) throw error;
    throw new CliError(
      `${error.message}\n\nThe data is restored up to ${inUtc(upTo)}, and the server is stopped. Once that is mended, start it: ${command('up')}${wayBack}`,
    );
  }
  stop.end();
  // The next restore then needs nothing the old server wrote.
  say('Taking a full copy');
  const full = ['--user', 'postgres', 'backup', 'onebrain-backup', '--full-now'];
  const copied = await finished('exec', '--no-TTY', ...full);
  if (copied.code !== 0) {
    io.stderr(
      `The full copy failed, and is tried again tonight. See it with: ${command('status')}\n${lastLines(copied.stderr, 5)}\n`,
    );
  }

  say(
    `\nOne Brain ${saved.version} is back at ${addressOf(saved)}, with everything up to ${inUtc(upTo)}.${damage ? ' What was saved after that is lost: the last piece of the backup is damaged.' : ''}`,
  );
  for (const { line, what } of others) {
    say(
      `The backup also holds ${what}. That is not in this server. To have that one instead, restore again with --replace --line ${line}${to === null ? '' : ` --to "${exactly(to)}"`}`,
    );
  }
  if (off && off !== saved.domain)
    say(`https://${off}, where the old server was, is off your tailnet.`);
  const lead = leadsHere(saved.domain, command('up'));
  if (lead) say(lead);
  if (saved.orchestration) {
    say(
      `The orchestration part is not in the backups. This starts it on this machine, with the data it finds here: ${command('up')}`,
    );
  } else if (did.stopPart) say(partStays(command('up')));
  say(`If the old server still runs somewhere, stop it: two servers must not write into the same backups.
Everyone is signed out of the admin page, and unused links have ended. A new link: ${command('link')}`);
  if (former) {
    const size = (await inside('du -sh "$1" | cut -f1', former.data).catch(() => '')).trim();
    say(`
The server that was here is stopped, and whole. Nothing removes it by itself.
  Its files, with its keys: ${holdsServer(former.files) ? former.files : `not found. To go back, put them into ${former.files}`}
  Its data: the folder ${former.data} in the volume ${DATA_VOLUME}${size && `, ${size}`}
Go back to it, with what it held then: ${command('restore --back')}
Remove its data for good, once nobody needs it:
  ${removal(image, former.data)}`);
    used = [name, former.data];
    const some = await older();
    if (some) say(some);
  }
  return 0;
}

/** For a machine with the orchestration part, whose server is now one that does not have it. */
const partStays = (again: string) =>
  `The orchestration part that ran here is stopped, and off your tailnet: this server does not have it. To add it: ${again} --with orchestration`;

/** What makes the server's address lead to this machine, or null for one that never left it. */
export function leadsHere(domain: string | null, again: string): string | null {
  if (domain === null) return null;
  return onTailnet(domain)
    ? `${domain} is the name of one machine on your tailnet, and Tailscale does not lead to this server yet. When this is another machine, remove the old one in Tailscale's admin console and give this one its name. Then run: ${again}`
    : `Point the DNS record of ${domain} at this machine and open its ports 80 and 443. The machines of your team then go on by themselves: nobody connects again.`;
}

function saveLines(files: string, saved: Saved, lines: Saved['lines']): Saved {
  const now = { ...saved, lines };
  const content = `${JSON.stringify(now, null, 2)}\n`;
  writeServer(files, { [SETTINGS_FILE]: { content, secret: false } });
  return now;
}

/**
 * Tells the backups of a restored server that it is not in use any more, but the line that it came
 * after. The other server has backups of its own, so nothing else there would say that this one was
 * only tried, and the next restore from there would take it for the newest state.
 */
async function leave(
  files: string,
  saved: Saved,
  lines: NonNullable<Saved['lines']>,
  run: Run,
  io: Io,
  around: Around,
): Promise<void> {
  const own = lines.at(-1)?.line ?? 1;
  const line = lines.at(-2)?.line ?? 1;
  const since = around.now();
  try {
    const { settings } = await makePlan(files, saved, {}, io, null);
    const compose = composeIn(files, run);
    const there = await lookAt(settings.backup, compose, around.now);
    // Somebody restored from there after this one: then theirs is in use, and so is what it wrote.
    if (newestLine(there) !== own) return;
    // It has all that the line before it holds, and more: it stays the newest state there is.
    if (!leftOut(own, await readLines(there, compose)).some((one) => one.line === line)) return;
    const secrets = readSecrets(files);
    if (!secrets) throw new CliError(`Its keys are not in ${files}.`);
    const now = saveLines(files, saved, [...lines, { line, since }]);
    await writeBundle({ settings, saved: now, secrets }, compose, around, { runs: false });
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    io.stderr(
      `The backups of the server in ${files} could not be told that it is not in use any more: ${error.message}\nA restore from there takes what that server saved, and names what is not in it.\n`,
    );
  }
}

/**
 * Has this machine run the server again that it ran before the last restore. It holds what it held
 * when it stopped. The other one stays as it is, so the same command goes to that one again.
 */
async function goBack(
  flag: string | undefined,
  io: Io,
  around: Around,
  forLook: Found,
): Promise<number> {
  const run = docker(io.env);
  const say = (line: string) => io.stdout(`${line}\n`);
  const given = serverDir(io.home, flag);
  const lock = await takeLock(run, given);
  let files: string;
  let from: string;
  let moment: number;
  /** The address of the server that is here, once this run took it off its tailnet. */
  let off: string | null = null;
  // What the tailnet has of the part, the folder of the server that is here says.
  const part = orchestration(run, io, around, () => [from], undefined, say);
  const goTo = (what: string, folder: string) => commandFor(what, folder, io.home);
  try {
    const { named, image, dir } = await lookHere(run, given, { alone: true });
    forLook.dir = dir; // the one that is here
    if (!named?.former || image === null) {
      throw new CliError(
        `There is no server to go back to: no restore put one in the place of another here. Start the one that is here: ${goTo('up', dir)}`,
      );
    }
    const { former, ...current } = named;
    ({ files } = former);
    from = current.files;
    const saved = settingsIn(files);
    if (!saved || !readSecrets(files)) {
      throw new CliError(
        `The files of that server, with its keys, are not in ${files}, and nothing else opens its data. Put them there, then run this again.`,
      );
    }
    const control = await inVolume(run, image, CONTROL, former.data);
    moment = stoppedAt(control);
    if (Number.isNaN(moment)) {
      throw new CliError(
        `The data of that server is gone: the folder ${former.data} is not in the volume ${DATA_VOLUME} any more. Go on with the one that is here, or restore from the backups.`,
      );
    }
    const { runs } = await containersHere(run);
    const left = settingsIn(from);
    const both = isDeepStrictEqual(left?.backup, saved.backup);
    const line = lineIn(control);
    const step = stepper(say, run, '\n\nNothing was changed.');
    // Before the server that is here stops: when this refuses, that one just runs on.
    await step('Looking whether another server writes into its backups', [], async () => {
      const own = both ? lineIn(await inVolume(run, image, CONTROL, current.data)) : undefined;
      // The server that runs here had looked for the others when it came. One that is stopped tells
      // nothing of who came since: then this always waits.
      const newest = own && runs ? Math.max(own, line) : 0;
      await mustNotShare(saved.backup, composeIn(files, run), { newest, own }, io, around);
    });
    // Before it stops, and not at all when Tailscale refuses. The server that runs next is told to
    // Tailscale by its own `up`, below, and so is the orchestration part when that server has it.
    /** The command that has the part run again beside the server that is here. */
    const partAgain = `${goTo('up', from)}${left?.orchestration ? '' : ' --with orchestration'}`;
    /**
     * How the part stands after a run that ends here, for a person: its units, and each of its
     * addresses. Empty when this run changed nothing of it, and only then was nothing changed.
     */
    const partNow = async (): Promise<string> => {
      const stopped = part.stoppedBy(partAgain);
      const where = await part.where(`. ${partAgain} puts it back.`).catch(() => '');
      return stopped || where.includes(NOT_THERE) ? `${stopped && `\n${stopped}`}${where}` : '';
    };
    const { off: its } = await part.stop().catch(async (error: Error) => {
      // Tailscale or systemd refused on the way: the server that is here was not touched.
      const where = await part.where(`. ${partAgain} puts it back.`).catch(() => '');
      const stopped = part.stoppedBy(partAgain);
      throw new CliError(`${error.message}${stopped && `\n${stopped}`}${where}`);
    });
    if (its.length) say(`Took ${its.join(' and ')} of the orchestration part off your tailnet.`);
    off = await leaveTailnet(io.env, from, say).catch(async (error: Error) => {
      if (!(error instanceof CliError)) throw error;
      const its = await partNow();
      if (!its) throw new CliError(`${error.message}\n\nNothing was changed.`);
      // The part went first, and is stopped by now. So not "nothing": what was changed and what
      // was not, and the command for either way on.
      const still = await stillOpen(program('tailscale', io.env), from, [HTTPS]).catch(() => []);
      const leads = still
        .map((one) => `, and ${one.address} ${one.sure ? 'still leads' : 'may still lead'} to it`)
        .join('');
      throw new CliError(
        `${error.message}\n\nThe server that is here was not changed: it ${runs ? 'runs on' : 'is stopped, as it was'}${leads}.${its}\nOr go back all the same, once Tailscale takes the address off: ${goTo('restore --back', from)}`,
      );
    });
    try {
      await stepper(say, run, '')('Stopping the server that is here', [], async () => {
        if (lock.cutOff) await stopRestoring(run);
        await stopServer(run);
      });
      // From now on the line of this one goes on, and not that of the other.
      const lines = (both ? left : saved)?.lines ?? [];
      if (lines.length && lines.at(-1)?.line !== line) {
        saveLines(files, saved, [...lines, { line, since: around.now() }]);
      }
      if (!both && left?.lines?.length) await leave(from, left, left.lines, run, io, around);
      await mark(run, image, BACK, { ...former, former: current });
      await switchTo(run, image, BACK);
    } catch (error) {
      // As after a restore: it may have been done.
      const now = await lookHere(run, given, { alone: true, image }).catch(() => null);
      if (now?.named?.data !== former.data) {
        const again = runs
          ? await startAgain(run, from, io.home).then(
              () =>
                `The server that this machine had runs again. Once that is mended, run this again.${off ? `\nhttps://${off} is off your tailnet. ${goTo('up', from)} puts it back.` : ''}`,
              (problem: Error) => problem.message,
            )
          : `The server that is here is stopped, as it was. Start it: ${goTo('up', from)}`;
        const its = await partNow();
        throw new CliError(
          `${(error as Error).message}\n\nNothing was changed${its && ' but the orchestration part'}. ${again}${its}`,
        );
      }
    }
  } finally {
    await lock.release();
  }
  forLook.dir = files; // the one that this machine runs from here on
  try {
    await up(['--dir', files], io, around, { looked: true });
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(
      `${error.message.replace(AGAIN, '')}\n\nThe server in ${files} is the one of this machine again, and it does not run well yet. Once that is mended, start it: ${goTo('up', files)}\nOr go back to the one that ran: ${goTo('restore --back', files)}`,
    );
  }
  if (off && off !== settingsIn(files)?.domain) {
    say(`https://${off}, where the other server was, is off your tailnet.`);
  }
  say(`
This is the server in ${files} again, with everything up to ${inUtc(moment)}, when it stopped.
What was saved since then is in the other one, in ${from}. Go to that one again: ${goTo('restore --back', files)}`);
  if (part.isHere() && !settingsIn(files)?.orchestration) say(partStays(goTo('up', files)));
  return 0;
}
