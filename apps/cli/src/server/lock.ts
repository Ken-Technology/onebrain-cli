import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { CliError } from '../client.ts';
import { must, noAnswer, type Run } from './docker.ts';
import { runs } from './write.ts';

// One run at a time changes the machine's server. A machine has one server, whatever folder its files
// are in, so the lock is where its data is: in Docker, as an empty volume whose label says who has it.
//
// Making a volume is one step, and whoever is first has its name. But nobody can remove one only if
// it is still the one they looked at. So nobody removes the volume of a run that was killed: the
// next run takes the name that follows from it. A run that lets go removes them from the first on.

const FIRST = 'onebrain_run';
const LABEL = 'onebrain.run';

type Link = {
  token: string;
  pid: number;
  /** When that process began, as only Linux says: a later one may get its number. */
  start: string;
  at: number;
  dir: string;
};

export type Lock = {
  /** A run before this one was killed. Docker may still be at what it asked for. */
  cutOff: boolean;
  release: () => Promise<void>;
};

const startOf = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)?.split(' ')[19] ?? '';
  } catch {
    return '';
  }
};
const isAtWork = ({ pid, start, at }: Link) =>
  pid !== process.pid &&
  runs(pid) &&
  (start ? startOf(pid) === start : at > Date.now() - uptime() * 1000);

/** The volumes from the first on, and the name that the next one takes. */
async function look(run: Run) {
  const names: string[] = [];
  const links: Link[] = [];
  for (let next = FIRST; ; ) {
    const format = `{{index .Labels "${LABEL}"}}`;
    const { code, stdout, stderr } = await run('volume', 'inspect', '--format', format, next);
    if (code !== 0 && /no such volume/i.test(stderr)) return { names, links, next };
    if (code !== 0) throw noAnswer(stderr);
    const link = JSON.parse(stdout) as Link;
    names.push(next);
    links.push(link);
    next = `${FIRST}_${link.token}`;
  }
}

const busy = ({ pid, dir }: Link) =>
  new CliError(
    `Another run is changing this server (process ${pid}), with the folder ${dir}. Wait until it is done.`,
  );

/** Throws when another run is at work. */
export async function mustBeAlone(run: Run): Promise<void> {
  const other = (await look(run)).links.find(isAtWork);
  if (other) throw busy(other);
}

export async function takeLock(run: Run, dir: string): Promise<Lock> {
  const found = await look(run);
  const other = found.links.find(isAtWork);
  if (other) throw busy(other);
  const { pid } = process;
  const token = randomBytes(6).toString('hex');
  const link: Link = { token, pid, start: startOf(pid), at: Date.now(), dir };
  await must(run('volume', 'create', '--label', `${LABEL}=${JSON.stringify(link)}`, found.next));
  // When the name was taken, Docker answers the same and keeps the volume of who was first. And one
  // that follows from a volume that is gone by now is on no way that anybody goes.
  const quicker = (await look(run)).links.at(-1);
  if (quicker?.token !== token) {
    throw quicker && isAtWork(quicker)
      ? busy(quicker)
      : new CliError('Another run changed this server just now. Run this again.');
  }
  return {
    cutOff: found.links.length > 0,
    release: async () => {
      for (const name of [...found.names, found.next]) await run('volume', 'rm', name);
    },
  };
}
