import { existsSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CliError } from '../client.ts';
import { quoted, SELF, serverDir } from './dir.ts';
import { composeIn, lastLines, must, noAnswer, type Run } from './docker.ts';
import { SECRETS_FILE } from './secrets.ts';
import { readSettings, type Saved, SETTINGS_FILE } from './settings.ts';
import { DATA_VOLUME, imagesOf, PGVOLUME, PROJECT, RESTORING } from './templates.ts';
import { servicesOf } from './up.ts';

// Which server this machine runs. The data of each is a folder in one volume, and its files are in a
// folder of this machine. A restore makes a server beside the one that is here and never touches that
// one. The file NAMED in the volume says which of them runs. Without it, as on a machine that was never
// restored, that is the one `up` made: its data is in `pgdata`.
//
// A restore starts with a mark in the volume, <name>.next, which holds what NAMED is to say. Its last
// step moves that file to NAMED. This one rename ends the mark and changes the server, so a restore
// that is cut off anywhere leaves the old server whole and a place that says it is unfinished. The next
// run that has the lock renames the mark to <name>.left first. What the run before it may still have
// under way in Docker then finds no mark, and changes nothing any more.

const NAMED = 'server.json';
/** The mark of `restore --back`. It makes no place, so nothing of it is ever left. */
export const BACK = 'back';
/** Where a volume that a restore made says which image can look into it. */
const IMAGE = 'onebrain.image';
/** A place that a restore makes has this in front of its time, in the volume and in the folder. */
const RESTORED = /^restored-\w+$/;
export const restoredAt = (ms: number) =>
  `restored-${new Date(ms).toISOString().replace(/[-:.]/g, '')}`;

export type Place = {
  /** The folder of its files. */
  files: string;
  /** The folder of its data, in the volume. */
  data: string;
};
/** What NAMED holds: the server that runs, and the one that it came in the place of. */
export type Named = Place & { former?: Place };
export type Here = {
  /** The folder with the files of the server that runs here, or of the one that `up` will make. */
  dir: string;
  /** Null when nothing says which one can look into the volume. */
  image: string | null;
  named: Named | null;
  /** Whether the volume holds the data of a server, named or not. */
  held: boolean;
  /** What restores left that did not finish. Without `alone` one of them may still be at work. */
  left: Place[];
};

/** Runs a script where the data of the servers is. */
export const inVolume = (run: Run, image: string, script: string, ...args: string[]) =>
  must(
    run(
      ...['run', '--rm', '--network', 'none', '--user', 'postgres', '--entrypoint', 'sh'],
      ...['--volume', `${DATA_VOLUME}:${PGVOLUME}`, image],
      ...['-euc', `cd ${PGVOLUME}\n${script}`, 'sh', ...args],
    ),
  );

/** What `pg_controldata` says of the data in a folder of the volume, or '' without a database there. */
export const CONTROL = 'if [ -e "$1/PG_VERSION" ]; then LC_ALL=C TZ=UTC pg_controldata "$1"; fi';
/** The line of the stream of changes (copies.ts) that this data was on when it stopped. */
export const lineIn = (control: string) =>
  Number(/^Latest checkpoint's TimeLineID: +(\d+)$/m.exec(control)?.[1]);

// A mark that is not taken yet is of a restore that is at work, or of one that was cut off.
const LOOK = `if [ -e ${NAMED} ]; then cat ${NAMED}; elif [ -e pgdata/PG_VERSION ]; then echo held; else echo none; fi
for one in *.left *.next; do
  if [ "$one" != ${BACK}.next ]; then cat "$one" 2>/dev/null || true; fi
done`;
const TAKE_MARKS = `rm -f ${BACK}.next
for one in *.next; do
  if [ -e "$one" ] && ! mv "$one" "\${one%.next}.left"; then [ ! -e "$one" ]; fi
done`;

/** Before anything of a new place is made: `named` is what NAMED says once it is finished. */
export const mark = (run: Run, image: string, name: string, named: Named) =>
  inVolume(
    run,
    image,
    `printf '%s\\n' "$2" >"$1.tmp"\nsync "$1.tmp"\nmv "$1.tmp" "$1.next"`,
    name,
    JSON.stringify(named),
  );

/** The one step that changes which server this machine runs. */
export const switchTo = (run: Run, image: string, name: string) =>
  inVolume(run, image, `mv "$1.next" ${NAMED}\nsync .`, name);

/**
 * Removes what unfinished restores left: only a place that carries the mark, and the mark last. Answers
 * why it could not remove one, such as the files of another user. That one keeps its mark.
 */
export async function removeLeft(run: Run, image: string, left: Place[]): Promise<string[]> {
  const problems: string[] = [];
  if (left.length) await stopRestoring(run);
  for (const { files, data } of left) {
    if (!RESTORED.test(data) || basename(files) !== data) continue;
    try {
      rmSync(files, { recursive: true, force: true });
      await inVolume(run, image, 'if [ -e "$1.left" ]; then rm -rf "$1"; rm "$1.left"; fi', data);
    } catch (error) {
      problems.push(`${files}: ${lastLines((error as Error).message, 3)}`);
    }
  }
  return problems;
}

async function end(run: Run, project: string, ...more: string[]): Promise<void> {
  // `down` leaves what `compose run` started, such as the pgBackRest of a restore that was killed. One
  // that ends by itself in between is gone too, so what this says does not matter.
  const of = (what: string) => ['--filter', `label=com.docker.compose.${what}`];
  const found = await must(
    run('ps', '--all', '--quiet', ...of('oneoff=True'), ...of(`project=${project}`)),
  );
  if (found.trim()) await run('rm', '--force', ...found.trim().split(/\s+/));
  await must(run('compose', '--project-name', project, 'down', ...more, '--remove-orphans'));
}
/** Ends what a restore runs, which is a Compose project of its own. The volume of the data stays. */
export const stopRestoring = (run: Run) => end(run, RESTORING, '--volumes');
export const stopServer = (run: Run) => end(run, PROJECT);

/** The volume of the data: null when there is none, else the image that a restore wrote on it, or ''. */
export async function dataVolume(run: Run): Promise<string | null> {
  const format = `{{index .Labels "${IMAGE}"}}`;
  const { code, stdout, stderr } = await run('volume', 'inspect', '--format', format, DATA_VOLUME);
  if (code === 0) return stdout.trim();
  if (/no such volume/i.test(stderr)) return null;
  throw noAnswer(stderr);
}

/** The folder of the server that Docker has containers of, and whether it runs. */
export async function containersHere(run: Run): Promise<{ folder: string | null; runs: boolean }> {
  const labels = [`project=${PROJECT}`, 'service=postgres', 'oneoff=False'];
  const seen = await must(
    run(
      ...['ps', '--all', '--format'],
      '{{.State}} {{.Label "com.docker.compose.project.working_dir"}}',
      ...labels.flatMap((one) => ['--filter', `label=com.docker.compose.${one}`]),
    ),
  );
  const [, state, folder = null] = /^(\w+) (.+)/.exec(seen) ?? [];
  return { folder, runs: state === 'running' };
}

/** With the labels that Compose looks for, so that it takes the volume for its own. */
export const makeVolume = (run: Run, image: string) =>
  must(
    run(
      ...['volume', 'create', '--label', `com.docker.compose.project=${PROJECT}`],
      ...['--label', 'com.docker.compose.volume=pgdata', '--label', `${IMAGE}=${image}`],
      DATA_VOLUME,
    ),
  );

/** Whether a folder holds a server's files. The backups in it are no server. */
export const holdsServer = (dir: string) =>
  existsSync(dir) &&
  readdirSync(dir).some(
    (name) => [SECRETS_FILE, SETTINGS_FILE, 'compose.yml'].includes(name) || name.endsWith('.env'),
  );

/** For a person who has the data of a server here, and names a folder that is not that server's. */
export const notItsFolder = (dir: string) =>
  `This machine holds the data of a One Brain server already (the volume ${DATA_VOLUME}), and ${dir} does not hold its keys. New keys would not open it. Give that server's folder with --dir.`;

/** What restores left that did not finish, for a person to read. */
export const unfinishedHere = (left: Place[]) =>
  `A restore that did not finish left ${left.map(({ files }) => files).join(' and ')}, and its half of the data. It is in nobody's way: the next server restore removes it.`;

/** The command that removes the data of one server for good. Only a person runs it. */
export const removal = (image: string, data: string) =>
  `docker run --rm --network none --entrypoint rm --volume ${DATA_VOLUME}:/data ${image} -rf /data/${data}`;

/**
 * The databases of servers that no command goes to any more, each with its size and what removes it,
 * for a person to read. '' when there is none. `used` are the ones that NAMED says, or will say.
 */
export async function olderData(run: Run, image: string, used: string[]): Promise<string> {
  const script = `for one in */; do
  one=\${one%/}
  if [ ! -e "$one/PG_VERSION" ] || [ -e "$one.next" ] || [ -e "$one.left" ]; then continue; fi
  du -sh "$one" 2>/dev/null || true
done`;
  // It is only told beside something else, which must not fail for it.
  const said = await inVolume(run, image, script).catch(() => '');
  const found = said
    .split('\n')
    .map((line) => line.trim().split('\t'))
    .filter(([, data]) => data && !used.includes(data));
  if (!found.length) return '';
  return `Older databases in the volume ${DATA_VOLUME}, which no server here uses and --back does not go to. To remove one for good, once nobody needs it:
${found.map(([size, data = '']) => `  the folder ${data}, ${size}:\n    ${removal(image, data)}`).join('\n')}`;
}

export const settingsIn = (dir: string): Saved | null => {
  try {
    return readSettings(dir);
  } catch {
    return null; // damaged, which is a reason to restore
  }
};

/** An image that can look into the volume. Any server's will do: best one that is on this machine. */
async function imageNear(run: Run, dir: string, label: string): Promise<string | null> {
  const restored = existsSync(dir) ? readdirSync(dir).filter((name) => RESTORED.test(name)) : [];
  const folders = [
    ...restored
      .sort()
      .reverse()
      .map((name) => join(dir, name)),
    dir,
  ];
  const images = folders.flatMap((folder) => {
    const saved = settingsIn(folder);
    return saved ? [imagesOf(saved).postgres] : [];
  });
  if (label) images.push(label);
  for (const image of new Set(images)) {
    if ((await run('image', 'inspect', '--format', '{{.Id}}', image)).code === 0) return image;
  }
  return images[0] ?? null;
}

/**
 * What this machine holds. `given` is the folder of a command, which only helps to look. `alone` is for
 * a run that has the lock: no run before it changes the server after this.
 */
export async function lookHere(
  run: Run,
  given: string,
  { alone, image: known }: { alone: boolean; image?: string },
): Promise<Here> {
  const nothing: Here = { dir: given, image: null, named: null, held: false, left: [] };
  const label = await dataVolume(run);
  if (label === null) return nothing;
  const image = known ?? (await imageNear(run, given, label));
  if (image === null) return { ...nothing, held: true };
  const said = await inVolume(run, image, alone ? `${TAKE_MARKS}\n${LOOK}` : LOOK);
  const [first = '', ...left] = said.trim().split('\n');
  const named = first.startsWith('{') ? (JSON.parse(first) as Named) : null;
  return {
    dir: named?.files ?? given,
    image,
    named,
    held: first !== 'none',
    left: left.map((line) => JSON.parse(line) as Place),
  };
}

/** The folder that a person knows a server by: a restore made its files in there. */
export const folderOf = (files: string) =>
  RESTORED.test(basename(files)) ? dirname(files) : files;

/** The server that a command is for. Without --dir it is the one that this machine runs. */
export async function findServer(
  run: Run,
  home: string,
  flag: string | undefined,
  { alone } = { alone: false },
): Promise<Here> {
  const given = serverDir(home, flag);
  const here = await lookHere(run, given, { alone });
  if (flag === undefined || !here.named || [here.dir, folderOf(here.dir)].includes(given)) {
    return here;
  }
  throw new CliError(
    `This machine runs the server in ${here.dir}, and not the one in ${given}: a restore put it in its place. Give its folder: --dir ${quoted(folderOf(here.dir))}\nOr go back to the one before it: ${commandFor('restore --back', here.dir, home)}`,
  );
}

/** `onebrain server <name>` for the server with these files, as a person can run it from anywhere. */
export function commandFor(name: string, files: string, home: string): string {
  const dir = folderOf(files);
  return `${SELF} server ${name}${dir === serverDir(home) ? '' : ` --dir ${quoted(dir)}`}`;
}

/** Starts the server of a folder as it was, whatever is left of it in Docker. */
export async function startAgain(run: Run, files: string, home: string): Promise<void> {
  const saved = settingsIn(files);
  const start = ['up', '--detach', '--no-deps'];
  let why = '';
  try {
    if (!saved) throw new CliError(`There is no good ${SETTINGS_FILE} in ${files}.`);
    await stopServer(run); // a stop that was cut off may still be at it
    await must(composeIn(files, run)(...start, ...servicesOf(saved)));
    return;
  } catch (error) {
    why = lastLines((error as Error).message);
  }
  throw new CliError(
    `${why}\nThe server that ran here is stopped, and whole. Start it: ${commandFor('up', files, home)}`,
  );
}
