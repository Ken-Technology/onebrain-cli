import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { CliError, type Io } from '../client.ts';
import { mustBeFree, type Recovery, writeBundle } from './bundle.ts';
import { mustNotShare } from './copies.ts';
import { SELF } from './dir.ts';
import { composeIn, docker, lastLines, must, noAnswer, type Run } from './docker.ts';
import { type Found, lastLook } from './last-look.ts';
import { type Lock, mustBeAlone, takeLock } from './lock.ts';
import {
  adminIn,
  isName,
  NO_ADMIN,
  orchestration,
  orchestrationAddress,
  orchestrationImage,
  type Setup,
} from './orchestration.ts';
import { program } from './program.ts';
import { createSecrets, readSecrets } from './secrets.ts';
import {
  CONTROL,
  commandFor,
  containersHere,
  findServer,
  inVolume,
  lineIn,
  notItsFolder,
  stopRestoring,
  stopServer,
  unfinishedHere,
} from './servers.ts';
import {
  type Ask,
  embedsElsewhere,
  FLAGS,
  type Flags,
  makePlan,
  readSettings,
  type Saved,
  SETTINGS_FILE,
} from './settings.ts';
import {
  arrive,
  caddyAnswers,
  caddyHolds,
  leadsToServer,
  leave,
  mayBeOnTailnet,
  mayPublish,
  notNamed,
  serverOffByHand,
  takeOff,
} from './tailnet.ts';
import { hasPrivateImages, onTailnet, renderServer } from './templates.ts';
import { forgetKept, keepFiles, putBack } from './way-back.ts';
import { type Files, writeServer } from './write.ts';

/** What a test puts in the place of this machine, its clock and its terminal. */
export type Around = {
  /** Null without a terminal: nothing is asked. */
  ask: Ask | null;
  platform: NodeJS.Platform;
  /** Bytes a program can still take. */
  freeMemory: () => number;
  /** Bytes free on the disk that holds this path. */
  freeDisk: (path: string) => number;
  /** Does the server answer at its public address? */
  answers: (url: string) => Promise<boolean>;
  /** For the bucket that holds the recovery bundle. */
  fetch: typeof fetch;
  sleep: (ms: number, stop?: AbortSignal) => Promise<void>;
  now: () => number;
};

const free = (path: string): number => {
  try {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize;
  } catch {
    // On a Mac, Docker's own folder is inside its virtual machine.
    return Number.POSITIVE_INFINITY;
  }
};

export const thisMachine = (ask: Ask | null): Around => ({
  ask,
  platform: process.platform,
  freeMemory: freemem,
  freeDisk: free,
  answers: (url) =>
    fetch(url, { signal: AbortSignal.timeout(10_000) }).then(
      (response) => response.ok,
      () => false,
    ),
  fetch,
  sleep: (ms, signal) => setTimeout(ms, undefined, { signal }),
  now: Date.now,
});

export function notOnWindows({ platform }: Around): void {
  if (platform !== 'win32') return;
  throw new CliError('A One Brain server runs on Linux or a Mac. On Windows, run this inside WSL.');
}

const GB = 1024 ** 3;
/**
 * What Docker must have, and what must be free on the first run. The services may take 4.5 GB
 * together, or 2.7 GB when a hosted model embeds. A machine sold as 6 GB shows a little less.
 */
const MEMORY = {
  local: { sold: 6, least: 5.5 * GB, free: 4.5 * GB },
  hosted: { sold: 4, least: 3.5 * GB, free: 2.5 * GB },
};
/**
 * The way out for a machine that is too small. Measured under a minute of saves and searches: all
 * services together took 0.6 GB at most, and 2.7 GB with the model here. What a provider may read
 * is the person's to weigh.
 */
const HOSTED = `Or have a hosted model do the embedding: --embeddings openai --embeddings-key <file>. One Brain then takes about 0.6 GB in place of 2.7, so a machine with 4 GB is enough, and the text of every memory and every search goes to that provider.`;
/** The images, the embedding model, and room for a new database with its backups. */
const FREE_DISK = 10 * GB;
export const inGB = (bytes: number) => `${(bytes / GB).toFixed(bytes < GB / 10 ? 3 : 1)} GB`;

/**
 * Docker, Compose, memory and disk: everything that would stop a run half way. Answers the memory that
 * Docker has.
 */
export async function checkMachine(
  run: Run,
  { first, hosted }: { first: boolean; hosted: boolean },
  around: Around,
): Promise<number> {
  const compose = await run('compose', 'version', '--short');
  const found = compose.stdout.trim();
  const [, major, minor] = /^v?(\d+)\.(\d+)/.exec(compose.code === 0 ? found : '') ?? [];
  // 2.22 is the first whose `pull` takes --policy.
  if (!(Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 22))) {
    throw new CliError(
      `One Brain needs Docker Compose 2.22 or newer, and this machine has ${major ? found : 'none'}: https://docs.docker.com/compose/install/`,
    );
  }
  const info = await run('info', '--format', '{{.MemTotal}} {{.DockerRootDir}}');
  const [, memory, root] = /^(\d+) (.+)$/.exec(info.stdout.trim()) ?? [];
  if (info.code !== 0 || !Number(memory) || !root) {
    throw new CliError(
      `Docker does not answer. Is it running, and may this user use it?\n${lastLines(info.stderr, 5)}`,
    );
  }
  const needs = hosted ? MEMORY.hosted : MEMORY.local;
  const wayOut = hosted ? '' : `\n${HOSTED}`;
  if (Number(memory) < needs.least) {
    throw new CliError(
      `One Brain needs a machine with ${needs.sold} GB of memory, and Docker has ${inGB(Number(memory))}. Use a larger one.${wayOut}`,
    );
  }
  // Later runs find the server's own memory and disk in use.
  if (!first) return Number(memory);
  // A Mac counts only pages that hold nothing at all as free, which are always few.
  if (around.platform !== 'darwin' && around.freeMemory() < needs.free) {
    throw new CliError(
      `Only ${inGB(around.freeMemory())} of memory is free, and One Brain needs ${inGB(needs.free)} to start. Stop something else first.${wayOut}`,
    );
  }
  if (around.freeDisk(root) < FREE_DISK) {
    throw new CliError(
      `Only ${inGB(around.freeDisk(root))} is free on the disk of ${root}, and One Brain needs ${inGB(FREE_DISK)} to start.`,
    );
  }
  return Number(memory);
}

const ABOUT_KEY = `
The recovery key opens your data again if this machine and its keys are lost: with it
and the backups, ${SELF} server restore builds the server again. It is shown
this once and is not stored on this server. Keep it away from this machine.
`;

/** Shows the recovery key and waits until the person has it. */
async function showKey(key: string, io: Io, ask: Ask | null) {
  io.stdout(`${ABOUT_KEY}\n${key}\n`);
  while (
    ask &&
    !/^y(es)?$/i.test((await ask('Do you have the key in a safe place? (yes)')).trim())
  );
}

const API_READY =
  "fetch('http://127.0.0.1:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))";
// Any answer but 200 means the model is still loading. The token stays inside the container.
const MODEL_READY =
  "fetch('http://127.0.0.1:8788/embed', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.WORKER_EMBED_TOKEN }, body: JSON.stringify({ text: 'ready', kind: 'query' }) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))";

/** Runs a script of the server image once, beside the services. No argument may be a secret. */
const script = (compose: Run, service: string, name: string, ...args: string[]) =>
  compose(
    ...['run', '--rm', '--no-deps', '--no-TTY', '--workdir', '/app/packages', service],
    ...['node', `domain/src/${name}`, ...args],
  );
/** What it printed. One that fails is a CliError with its last lines: not for a script that prints a key. */
export const once = (compose: Run, service: string, name: string, ...args: string[]) =>
  must(script(compose, service, name, ...args));

/** A new one-time link for a person of the server's team. Without an email: its one admin. */
export const makeLink = async (
  compose: Run,
  { workspace, email }: { workspace: string; email?: string | undefined },
  kind: 'connect' | 'page',
) =>
  (
    await once(
      compose,
      'migrate',
      'invite-link.ts',
      ...[`--workspace=${workspace}`, ...(email ? [`--email=${email}`] : []), `--kind=${kind}`],
    )
  ).trim();

export const addressOf = ({ domain, port }: Pick<Saved, 'domain' | 'port'>) =>
  domain === null ? `http://localhost:${port}` : `https://${domain}`;

/** The services that run all the time. */
export const servicesOf = ({ domain }: Pick<Saved, 'domain'>) => [
  'postgres',
  'api',
  'worker',
  'backup',
  ...(domain === null ? [] : ['caddy']),
];

/**
 * Every file of the server's folder. Throws a CliError for a setting that is not valid. `board`: the
 * address of the orchestration part, which only `server up` knows.
 */
export const filesOf = ({ settings, saved, secrets }: Recovery, board?: string): Files => ({
  ...renderServer(settings, secrets, board),
  [SETTINGS_FILE]: { content: `${JSON.stringify(saved, null, 2)}\n`, secret: false },
});

export async function pullImages(compose: Run, saved: Saved): Promise<void> {
  const { code, stderr } = await compose('pull', '--quiet', '--policy', 'missing');
  if (code !== 0) throw new CliError(pullProblem(stderr, saved));
}

/** `images`: they were given by name, so they come from a registry of the person's own. */
type Pulled = { version: string; images?: unknown };
/** One image alone, for what has to be done before the files of its server are here. */
export async function pullImage(run: Run, image: string, saved: Pulled): Promise<void> {
  if ((await run('image', 'inspect', '--format', '{{.Id}}', image)).code === 0) return;
  const { code, stderr } = await run('pull', '--quiet', image);
  if (code !== 0) throw new CliError(pullProblem(stderr, saved, image));
}

function pullProblem(stderr: string, { version, images }: Pulled, image = ''): string {
  if (images) {
    return `${lastLines(stderr, 5)}\nThe images were given by name: check the names, or sign in to their registry with docker login.`;
  }
  if (/manifest unknown|not found/i.test(stderr))
    return `There are no images of version ${version}. \`npm view @useonebrain/cli versions\` lists the versions there are. The images of a new one follow it within the hour.`;
  const refused = /denied|unauthorized|authentication required|forbidden|\b40[13]\b/i.test(stderr);
  const board = image.includes('/onebrain-orchestration:');
  if (refused && (board || hasPrivateImages(version))) {
    const what = board
      ? 'The image of the board is private, and GitHub refused it.'
      : `The images of version ${version} are private, and GitHub refused them. From 0.4.0 on they are public.`;
    return `${what} Sign in with a GitHub user who may read ${board ? 'it' : 'them'} and a token with read:packages, then run this again:
  docker login ghcr.io --username <github user> --password-stdin < token.txt`;
  }
  // Anybody may pull the others. So a refusal means that GitHub does not know this image, or that somebody
  // else answered: an old sign-in of this machine, or a proxy.
  if (refused) {
    return `${lastLines(stderr, 5)}\nGitHub refused the images of version ${version}, which need no sign-in. Check that this version exists (\`npm view @useonebrain/cli versions\`); the images of a new one follow it within the hour. If it does, an old sign-in on this machine may be in the way: run \`docker logout ghcr.io\` and then this again. A proxy between this machine and ghcr.io can refuse them too.`;
  }
  return `${lastLines(stderr, 5)}\nThe images did not arrive. This machine has to reach ghcr.io and pkg-containers.githubusercontent.com over HTTPS: check its network, its DNS and any proxy, then run this again.`;
}

export type Step = <T>(line: string, services: string[], work: () => Promise<T>) => Promise<T>;
/**
 * Says each step. One that fails is named, with the last lines of its services and then `after`.
 * `also` is asked then, for what a failure at this point leaves and the person has to know.
 */
export const stepper =
  (say: (line: string) => void, compose: Run, after: string, also?: () => Promise<string>): Step =>
  async (line, services, work) => {
    say(line);
    try {
      return await work();
    } catch (error) {
      // A file or a folder this user may not write is theirs to mend too. The rest is a bug of ours.
      const theirs = error instanceof CliError || (error as NodeJS.ErrnoException).syscall;
      if (!theirs) throw error;
      const log = services.length
        ? await compose('logs', '--no-color', '--tail', '20', ...services)
        : null;
      const shown = log?.stdout.trim() ? `\n\nIts last lines:\n${log.stdout.trimEnd()}` : '';
      const more = (await also?.().catch(() => '')) ?? '';
      throw new CliError(
        `this step failed: ${line}\n${(error as Error).message}${shown}${after}${more}`,
      );
    }
  };

/** Docker, the server's own services in it, and what is around them. */
export type Machine = { run: Run; compose: Run; around: Around };

/** Asks until the answer is yes. A service that keeps ending is given up on. */
export async function waitFor(
  service: string,
  minutes: number,
  { run, compose, around }: Machine,
  ready: () => Promise<boolean>,
): Promise<void> {
  for (const end = around.now() + minutes * 60_000; around.now() < end; ) {
    if (await ready()) return;
    const found = await compose('ps', '--all', '--quiet', service);
    if (found.code !== 0) throw noAnswer(found.stderr); // it would never be ready
    const id = found.stdout.trim();
    const state = id
      ? await run('inspect', '--format', '{{.RestartCount}} {{.State.OOMKilled}}', id)
      : null;
    const [, restarts = '0', killed] = /^(\d+) (\w+)/.exec(state?.stdout ?? '') ?? [];
    if (Number(restarts) >= 3) {
      const why = killed === 'true' ? ': it needs more memory than it may take' : '';
      throw new CliError(`The ${service} service keeps ending${why}.`);
    }
    await around.sleep(3000);
  }
  throw new CliError(`The ${service} service was not ready after ${minutes} minutes.`);
}

/** Starts all but Postgres, and waits until the API answers inside its container. */
export async function startServices(step: Step, saved: Saved, machine: Machine): Promise<void> {
  const { compose } = machine;
  const rest = servicesOf(saved).filter((name) => !['postgres', 'api', 'worker'].includes(name));
  await step('Starting One Brain', ['api', 'worker'], async () => {
    const start = ['up', '--detach', '--no-deps', '--remove-orphans'];
    await must(compose(...start, '--force-recreate', 'api', 'worker'));
    await must(compose(...start, ...rest)); // never cuts off a backup that is being made
  });
  await step('Waiting for the API', ['api'], () =>
    waitFor('api', 3, machine, () => answersIn(compose, 'api', API_READY)),
  );
}

/**
 * Waits for the embedding model. The worker's own is downloaded on the first start. A hosted one
 * answers at once, or its key or its address is wrong: the log says which.
 */
export const waitForModel = (step: Step, { embeddings }: Saved, machine: Machine): Promise<void> =>
  step(
    embeddings
      ? `Waiting for the embedding model at ${embeddings.url}`
      : 'Waiting for the embedding model (614 MB the first time)',
    ['worker'],
    () =>
      waitFor('worker', embeddings ? 2 : 30, machine, () =>
        answersIn(machine.compose, 'worker', MODEL_READY),
      ),
  );

const answersIn = async (compose: Run, service: string, script: string) =>
  (await compose('exec', '--no-TTY', service, 'node', '-e', script)).code === 0;

/** Waits until Docker says that Caddy has its port of this machine, and Caddy answers for the name. */
const caddyReady = ({ domain, port }: Saved, machine: Machine): Promise<void> =>
  waitFor(
    'caddy',
    2,
    machine,
    async () =>
      (await caddyHolds(machine.compose, port)) &&
      (await caddyAnswers(machine.compose, domain as string)),
  );

export const AGAIN =
  '\n\nEverything is left as it is. Once that is mended, run the same command again.';

/**
 * onebrain server up: makes the server, or brings the one that is there to what the flags say. `looked`:
 * the caller has just looked whether another server writes into its backups. It is a command itself
 * (`restore --back`), and has the last look at the tailnet of its own.
 */
export async function up(
  args: string[],
  io: Io,
  around: Around,
  { looked } = { looked: false },
): Promise<number> {
  const whole = async (found: Found = {}) => {
    const locks: Lock[] = [];
    try {
      return await bring(args, io, around, locks, looked, found);
    } finally {
      for (const lock of locks) await lock.release();
    }
  };
  return looked ? whole() : lastLook(args, io, around, whole);
}

async function bring(
  args: string[],
  io: Io,
  around: Around,
  locks: Lock[],
  looked: boolean,
  forLook: Found,
): Promise<number> {
  const flags: Flags = parseArgs({ args, options: FLAGS }).values;
  notOnWindows(around);
  const say = (line: string) => io.stdout(`${line}\n`);
  const run = docker(io.env);
  await mustBeAlone(run);
  const here = await findServer(run, io.home, flags.dir);
  forLook.dir = here.dir; // the last look goes by the same answer
  const { dir } = here;
  const command = (name: string) => commandFor(name, dir, io.home);
  const compose = composeIn(dir, run);
  const machine = { run, compose, around };
  /** Asked when a step fails, while Tailscale may lead to a port that Caddy does not have. */
  let guard: (() => Promise<string>) | null = null;
  /** The same for the orchestration part, from the first change to the end. */
  let partGuard: (() => Promise<string>) | null = null;
  const step = stepper(
    say,
    compose,
    AGAIN,
    async () => ((await guard?.()) ?? '') + ((await partGuard?.()) ?? ''),
  );

  /** Throws when this folder's keys do not open the data that is here. */
  const look = ({ held }: { held: boolean }) => {
    const found = { secrets: readSecrets(dir), old: readSettings(dir) };
    if (!found.secrets && held) throw new CliError(notItsFolder(dir));
    return found;
  };
  const old = readSettings(dir);
  /** What may be the server's on the tailnet and stays, as no command can tell: the person reads it. */
  const heard = new Set<string>();
  const left = (line: string) => {
    if (!heard.has(line)) say(`  ${line}`);
    heard.add(line);
  };
  const tailscale = program('tailscale', io.env);
  // What the tailnet has of the part is written down in this folder too, and judged as the server's.
  const part = orchestration(run, io, around, () => [dir], old?.orchestration?.at, left);
  /** A run before this one was killed: Docker may still be at what it asked for. */
  let cutOff = false;
  /**
   * Whether this run took an address of the part off the tailnet, or out of what earlier runs wrote
   * down of the tailnet in this folder: it then changed something.
   */
  let narrowed = false;
  // First of all. The part is never open wider than One Brain itself, and this server answers on this
  // machine alone: what the tailnet still has of the part (a run of an earlier version left it there,
  // or a hand in settings.json) goes before this run looks at anything else, or can fail on it.
  if (old?.domain === null && part.noted()) {
    const early = await takeLock(run, dir);
    cutOff = early.cutOff; // letting go takes the marks of that run with it
    /** What earlier runs wrote down of the tailnet, as it stands (tailnet.ts). Null for none. */
    const file = join(dir, 'tailnet.json');
    const note = () => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    };
    const noted = note();
    try {
      const narrow = stepper(say, compose, '', () => part.where('.'));
      const off = await narrow(
        'Taking the orchestration part off your tailnet: One Brain answers on this machine alone, and the part is never open wider than that',
        [],
        part.leave,
      );
      // The look itself takes an address out of the file when the tailnet has it no more.
      const forgot = !off.length && note() !== noted;
      if (off.length) say(`  Took ${off.join(' and ')} off it.`);
      if (forgot) say(`  What ${file} said of addresses that your tailnet has no more is deleted.`);
      narrowed = off.length > 0 || forgot;
    } finally {
      await early.release();
    }
  }
  let memory = 0;
  const found = await step('Checking Docker, memory and disk', [], async () => {
    const hosted = embedsElsewhere(flags, old);
    memory = await checkMachine(run, { first: !old?.admin, hosted }, around);
    return look(here);
  });
  let { secrets } = found;
  const first = secrets === null;
  const recoveryFile = flags['recovery-key-file']
    ? resolve(io.cwd, flags['recovery-key-file'])
    : null;
  if (first && recoveryFile && (existsSync(recoveryFile) || !existsSync(dirname(recoveryFile)))) {
    throw new CliError('--recovery-key-file is a new file, in a folder that is there.', 2);
  }

  const plan = await makePlan(dir, old, flags, io, around.ask);
  // A person may have taken an hour to answer. From here to its end this run is the only one: a
  // restore in between would find its server started, or its settings written over.
  const lock = await takeLock(run, dir);
  locks.push(lock);
  cutOff ||= lock.cutOff;
  const now = await findServer(run, io.home, flags.dir, { alone: true });
  if (now.dir !== dir || !isDeepStrictEqual(look(now), found)) {
    throw new CliError(
      'Another run changed this server in the meantime. Nothing was done: run this again.',
    );
  }
  if (now.left.length) say(unfinishedHere(now.left));
  const { saved } = plan;
  let recoveryKey: string | null = null;
  if (!secrets) ({ secrets, recoveryPrivateKey: recoveryKey } = createSecrets());
  const all: Recovery = { settings: { ...plan.settings, memory }, saved, secrets };
  /** Where the server is told that the orchestration part is: `BOARD_URL`. Nowhere without the part. */
  let board: string | undefined;
  const files = () => filesOf(all, board);
  files(); // A value that is not valid stops here, before anything is shown or written.
  // Whose the tailnet's https port is, the folder says: the settings in it, the ones that ran before an
  // update that was cut off, and what an earlier run wrote down when it told Tailscale.
  const checkTailnet = (tailscale: Run, to: Saved, written: Saved | null) =>
    mayPublish(tailscale, to, dir, [written]);
  const tailnet = onTailnet(saved.domain);
  if (tailnet) await step('Looking at Tailscale', [], () => checkTailnet(tailscale, saved, old));
  const drops = flags.without !== undefined;
  const has = saved.orchestration !== undefined && !drops;
  // Also when the settings forgot the part and its units or its socket are on this machine.
  const forgotten = !has && !drops && part.takesPort(saved) && (await part.isAround());
  if (has || forgotten) part.mustBeApart(saved, forgotten);
  // Before anything changes: a server that has the part does not go to this machine alone with it.
  if (saved.domain === null && !drops && (old?.orchestration || part.noted())) {
    const again = command('up');
    throw new CliError(
      old?.domain
        ? `This server has the orchestration part, which is never open wider than One Brain itself, and without a domain One Brain answers on this machine alone. Nothing was changed. Take the part off in the same run: ${again} --domain '' --without orchestration\nOr keep the domain, ${old.domain}: the part then stays as it is.`
        : `This server has the orchestration part, which is never open wider than One Brain itself, and without a domain One Brain answers on this machine alone. Give the server a domain: ${again} --domain <this machine's full name on your tailnet, or a public one>\nOr take the part off: ${again} --without orchestration`,
    );
  }
  const checkPart = (by: Step) =>
    by('Looking at what the orchestration part needs', [], () => part.check(saved));
  /** Gets the part's image, which holds its code. */
  const getPart = (by: Step) => {
    const image = orchestrationImage(saved);
    const from = { version: saved.version, images: saved.orchestration?.image };
    return by(`Getting ${image}`, [], () => pullImage(run, image, from));
  };
  // Only the run that adds it stops here, with nothing made. After that the server starts without it.
  const adds = has && !old?.orchestration ? await checkPart(step) : null;
  if (adds) {
    // Its image too, while nothing is written: a server from before the part has none. A run that
    // learned that at its end had the part in the settings by then, and every later run stopped there.
    const newer = saved.orchestration?.image
      ? ''
      : " When this server's version is from before the orchestration part, add --version <x.y.z> with a newer one: the same run then updates the server.";
    await getPart(
      stepper(say, compose, `\n\nNothing ${narrowed ? 'else ' : ''}was changed.${newer}`),
    );
  }
  // Under the name that it has, or is to get in this run. The one of today is known at the end, and
  // so is the right one when a hand wrote into the settings what is no name.
  const boardAt = has ? (adds?.at ?? saved.orchestration?.at) : undefined;
  if (boardAt && isName(boardAt)) board = orchestrationAddress(boardAt);
  if (plan.newBackup) {
    await step('Looking at the place for the backups', [], () =>
      mustBeFree(plan.settings.backup, all.secrets, around),
    );
  }
  const { backup } = plan.settings;
  if (backup.kind === 'folder' && !existsSync(backup.path)) {
    // One that was there before and is gone is a disk that is not mounted.
    if (!plan.newBackup) {
      throw new CliError(`The backup folder ${backup.path} is gone. Is its disk mounted?`);
    }
    await step(`Making the backup folder ${backup.path}`, [], async () => {
      mkdirSync(backup.path, { recursive: true, mode: 0o700 });
    });
  }
  const { image } = now;
  // A server that runs is at work in its backups already. One that is stopped may have lost them
  // meanwhile to another machine, which was given its backups and its recovery key.
  if (old && now.held && image && !plan.newBackup && !looked && !(await containersHere(run)).runs) {
    // A run that ends here changes nothing. What its address on the tailnet leads to then, the last
    // look of the command says (last-look.ts).
    await step('Looking whether another server writes into its backups', [], async () => {
      const own = lineIn(await inVolume(run, image, CONTROL, old.data ?? 'pgdata'));
      if (!own) return; // no data yet, or none that Postgres could start on: it says so itself
      const newest = Math.max(own, ...(old.lines ?? []).map(({ line }) => line));
      await mustNotShare(backup, compose, { newest }, io, around);
    });
  }
  // Shown before the folder is written: a run that stops in between then starts over with new keys.
  if (recoveryKey && recoveryFile) {
    const key = recoveryKey;
    await step(`Writing the recovery key to ${recoveryFile}`, [], async () =>
      writeFileSync(recoveryFile, key, { mode: 0o600, flag: 'wx' }),
    );
    say(`${ABOUT_KEY}The key is in ${recoveryFile}. Move it off this machine.\n`);
  } else if (recoveryKey) await showKey(recoveryKey, io, around.ask);
  else if (recoveryFile)
    say('The recovery key was made on the first run. It cannot be shown again.');

  const save = () => writeServer(dir, files());
  /** The address that this run took off the tailnet, and has not put back. */
  let off: string | null = null;
  /** These settings, when Caddy does not have their port now: the address must not lead there. */
  const behind = async (one: Saved) => ((await caddyHolds(compose, one.port)) ? null : one);
  /** Whether Tailscale is asked at all, and whether `leave` has looked at what the server has there. */
  let reads = false;
  let ours = false;
  guard = async () => {
    // Before `leave` has looked, the address still leads to the Caddy that ran before this run.
    if (!ours || !tailnet) return off ? `\nhttps://${off} is off your tailnet.` : '';
    const address = addressOf(saved);
    try {
      // The address must not lead to a port that Caddy lost, or never got.
      if (await behind(saved)) off = (await takeOff(tailscale, dir)) ?? off;
    } catch (problem) {
      // Two things failed at once. Tailscale's own words, and what takes the address off by hand.
      return `\n${address} may still be on your tailnet, and Caddy is not at the port that it leads to:\n${(problem as Error).message}${serverOffByHand(problem as Error)}`;
    }
    return leadsToServer(tailscale, dir, saved).then(
      (leads) =>
        leads
          ? `\n${address} leads to the server on your tailnet, as before.`
          : `\n${address} is not on your tailnet until then.`,
      (problem: Error) =>
        `\nTailscale does not say where ${address} leads now:\n${problem.message}`,
    );
  };
  const partStands = (off: string) => part.where(off, has ? part.answers : undefined);
  if (has || drops) partGuard = () => partStands(drops ? '.' : ' until then.');
  /** Whether --without still has something to take off this machine: also its socket alone. */
  let leaves = drops && (saved.orchestration !== undefined || (await part.isAround()));
  /** Whether --without has keys to the memory to end: also after a run that was cut off before that. */
  const ends = drops && (saved.orchestration !== undefined || part.hasKeys());
  /**
   * For a server whose first admin is no admin of the team any more, or not on it: asks who the admin
   * is that has been on the team longest, and has the scripts act as them from now on. This command
   * acts for any admin already (`link`), so that is no new right: only the name in the audit log is
   * another, and is said. Asked of the migrate service, as `link`: the API's own connection sees no
   * team that the person it acts for is not on. False when the admin is the one that is saved.
   */
  const adminOfToday = async (): Promise<boolean> => {
    const now = adminIn(
      await once(
        compose,
        'migrate',
        'orchestration-setup.ts',
        ...[`--workspace=${saved.workspace}`, '--admin'],
      ),
    );
    if (!now) throw new CliError('The server did not say who is an admin of the team now.');
    if (now.admin === saved.admin) return false;
    saved.admin = now.admin;
    save();
    say(
      `  The first admin of this server is no admin of the team any more: this command now acts as ${now.email}, the admin who has been on the team longest, and the audit log names them for what it changes.`,
    );
    return true;
  };
  /**
   * What gives the part its place in the memory and takes it back, as the server's admin. When they
   * are none any more, the script says so and changes nothing, and it is asked again as today's.
   */
  const setup: Setup = async (...args) => {
    const ask = () =>
      script(
        compose,
        'api',
        'orchestration-setup.ts',
        ...[`--workspace=${saved.workspace}`, `--principal=${saved.admin}`, ...args],
      );
    const answer = await ask();
    return answer.code === NO_ADMIN && (await adminOfToday()) ? ask() : answer;
  };
  const takePartOff = async (by: Step) => {
    await by('Taking the orchestration part off this machine', [], part.remove);
    leaves = false;
    delete saved.orchestration; // only now: a run that was cut off before finds what to take off
    save();
    say(`  Its data and settings stay in ${part.folder}.`);
  };
  /** Why it is still here though --without was to take it off. Said last, once One Brain runs. */
  let stays: string | null = null;
  let before: Files | null = null;
  let was = old; // What last ran. After a run that was cut off, `old` is what that one wrote.
  try {
    await step(`Writing the server's files to ${dir}`, [], async () => {
      // A server that worked: what an update that fails goes back to.
      if (old?.admin) {
        before = keepFiles(dir);
        was = JSON.parse(before[SETTINGS_FILE]?.content ?? 'null') as Saved | null;
      }
      const next = files();
      for (const name of plan.replaces) if (next[name]) rmSync(join(dir, name), { force: true });
      save();
    });
    // Whether Tailscale may have something of this server. What it has is read from it, below.
    reads = tailnet || mayBeOnTailnet(dir, [old, was]);
    const which = saved.images?.server ?? `version ${saved.version}`;
    await step(`Getting the images of ${which}`, [], () => pullImages(compose, saved));
    // The server is to have the port that the part has, or is to answer on this machine alone, where
    // the part may not be open wider than it. So the part goes first of all that changes the server:
    // its addresses are off the tailnet before anything else answers at that port and before the
    // server's own address leaves the tailnet, also in a run that is killed in between, and while
    // the server that ran can still come back. When it stays, that one is started again, below.
    const narrows = saved.domain === null && !!old?.domain;
    if (leaves && (part.takesPort(saved) || narrows)) await takePartOff(step);
    await step('Starting Postgres', ['prepare', 'postgres'], async () => {
      if (cutOff) {
        // Docker may still be at what that run asked for, such as stopping this very server.
        await stopRestoring(run);
        // Caddy stops with the server, so what the tailnet has of it goes first.
        if (reads) off = await leave(tailscale, dir, saved, [old, was], async () => false, left);
        ours = reads;
        await stopServer(run);
      }
      await must(compose('up', '--detach', '--wait', 'postgres'));
    });
    // Before the migration, after which nothing goes back, and before Caddy leaves its port. Tailscale
    // is told where the server is only at the end, once Caddy answers there.
    if (reads) {
      const taken = await step('Looking at what your tailnet has of this server', [], () =>
        leave(tailscale, dir, saved, [old, was], (port) => caddyHolds(compose, port), left),
      );
      off = taken ?? off;
      ours = true;
      if (off)
        say(`  Took https://${off} off it${tailnet ? ', until Caddy answers at its port' : ''}.`);
    }
    if (partGuard && part.isHere()) {
      // What is wrong with the part does not stop the server: its own turn comes later, and says it.
      await step('Looking at what your tailnet has of the orchestration part', [], () =>
        part.tidy().catch(() => {}),
      );
    }
    await step('Preparing the database', [], () =>
      must(compose('run', '--rm', '--no-deps', '--no-TTY', 'migrate')),
    );
    forgetKept(dir);
  } catch (error) {
    if (!before || !(error instanceof CliError)) throw error;
    guard = null;
    const good = putBack(dir, before);
    const back = await compose('up', '--detach', '--no-deps', ...servicesOf(good));
    let led = '';
    /** Tailscale's own words when it does not take the address off: the person reads what is left. */
    let refused = '';
    const takeBack = async () => {
      const taken = await takeOff(tailscale, dir).catch((problem: Error) => {
        refused = `\n${problem.message}`;
        return null;
      });
      off = taken ?? off;
    };
    /** Why the address cannot go back: this machine has another name on its tailnet by now. */
    let renamed: string | null = null;
    if (onTailnet(good.domain)) {
      // This run asked Tailscale about the name that the server was to have, and not about this one.
      if (good.domain !== saved.domain) renamed = await notNamed(tailscale, good.domain as string);
      try {
        // Only to a Caddy that answers at its port again, and another program may have 443 by now.
        if (back.code !== 0) throw new CliError('It does not run.');
        if (renamed) throw new CliError(renamed);
        await arrive(tailscale, dir, good, () => caddyReady(good, machine));
        off = null;
        led = `\nhttps://${good.domain} leads to it on your tailnet.`;
      } catch {
        if (await behind(good)) await takeBack();
      }
    } else {
      // What is back has no Caddy at a port of the tailnet: nothing of this server may lead to one.
      await takeBack();
    }
    if (off) {
      const again = onTailnet(good.domain) ? ` This puts it back: ${command('up')}` : '';
      led = `\nhttps://${off} is off your tailnet.${renamed ? '' : again}`;
    }
    if (renamed) led += `${led ? ' ' : '\n'}${renamed}`;
    if (partGuard) {
      // The settings that are back name the part: when this run took it off before it failed, they
      // are not all that was here.
      const its = part.stoppedBy(command('up'));
      if (its) led += `\n${its}`;
      led += await partStands(`. This puts it back: ${command('up')}`).catch(() => '');
    }
    throw new CliError(
      `${error.message.split(AGAIN)[0]}\n\n${
        back.code === 0
          ? `Version ${good.version} is back, with the settings it had.`
          : `Version ${good.version} did not start again:\n${lastLines(back.stderr)}`
      }${led}${refused}`,
    );
  }

  if (!saved.admin) {
    await step(`Creating the team ${saved.team} and its admin ${saved.email}`, [], async () => {
      const made = await once(
        compose,
        'migrate',
        'bootstrap.ts',
        ...[`--org=${saved.team}`, `--owner-email=${saved.email}`],
        ...[`--workspace=${saved.workspace}`, '--json'],
      );
      const { ownerPrincipalId } = JSON.parse(made) as { ownerPrincipalId: string };
      saved.admin = ownerPrincipalId;
      save();
    });
  }
  // The cap is there from the start, so whoever switches learning on later cannot spend without one.
  // One that nobody chose follows the number of people: on the first run there is one.
  const { cap } = saved;
  if (!cap || plan.learn || plan.capCents !== null || (saved.model && !cap.chosen)) {
    await step(plan.learn ? 'Switching learning on' : 'Setting the monthly cap', [], async () => {
      const ask = () =>
        script(
          compose,
          'api',
          'loop-setup.ts',
          ...[`--workspace=${saved.workspace}`, `--principal=${saved.admin}`],
          ...(plan.capCents !== null
            ? [`--cap-cents=${plan.capCents}`]
            : cap && !cap.chosen
              ? [`--worked-out=${cap.cents}`]
              : []),
          ...(plan.learn ? ['--on'] : []),
        );
      // This script is refused too when the server's first admin is none any more, and it runs before
      // the part: it then ends as the part's does, and is asked again as today's admin. Any other
      // failure is told as it is, and nobody is asked who the admin is: the saved one stays.
      const first = await ask();
      const again = first.code === NO_ADMIN && (await adminOfToday().catch(() => false));
      const set = await must(again ? ask() : Promise.resolve(first));
      const { enabled, monthlyCapCents, capChosen } = JSON.parse(set) as {
        enabled: boolean;
        monthlyCapCents: number;
        capChosen: boolean;
      };
      const most = `$${monthlyCapCents / 100} a month`;
      const whose = capChosen ? '' : ' (1 a person, at least 5)';
      say(
        enabled
          ? `  It spends at most ${most} on the model${whose}. --cap changes that.`
          : `  At most ${most}${whose}, once learning is on.`,
      );
      saved.cap = { cents: monthlyCapCents, chosen: capChosen };
      save();
    });
  }
  if (!saved.model) {
    say('Only what agents save themselves is kept. Add a model key to learn from sessions.');
  }

  // After the last step that goes back. Its port is not the server's here, so whatever fails while it
  // is taken off, One Brain starts all the same: the run says it last, and does not end well.
  if (leaves) {
    stays = await takePartOff(stepper(say, compose, '')).then(
      () => null,
      (error: unknown) => {
        if (!(error instanceof CliError)) throw error;
        return error.message;
      },
    );
    // It is still here then, and people sign in to One Brain from it: the server, which this run's
    // files do not tell of it, knows where it is again before the API starts, below.
    const at = saved.orchestration?.at;
    if (stays !== null && at && isName(at)) {
      board = orchestrationAddress(at);
      save();
    }
  }
  if (drops) {
    partGuard =
      stays === null ? null : async () => `\n\nAnd before it, ${stays}${await partStands('.')}`;
  }
  // Before the wait for the address: a server whose domain does not lead here yet has backups too.
  await startServices(step, saved, machine);
  await step('Putting the recovery bundle beside the backups', [], () =>
    writeBundle(all, compose, around),
  );
  const address = addressOf(saved);
  if (tailnet) {
    await step(`Publishing ${address} on your tailnet`, ['caddy'], () =>
      arrive(tailscale, dir, saved, () => caddyReady(saved, machine)),
    );
    off = null;
  }
  guard = null;
  await step(`Waiting for ${address}`, saved.domain ? ['caddy'] : ['api'], async () => {
    for (const end = around.now() + 120_000; around.now() < end; ) {
      if (await around.answers(`${address}/healthz`)) return;
      await around.sleep(3000);
    }
    if (tailnet) {
      throw new CliError(
        `The server runs, and ${address} does not answer on this machine. The first certificate can take some minutes: run this again then. If other machines of your tailnet do reach it, go on with: ${command('link')}`,
      );
    }
    throw new CliError(
      saved.domain
        ? `The server runs, and ${address} does not lead to it. Point the DNS record of ${saved.domain} at this machine and open its ports 80 and 443: the certificate then comes by itself. If other machines do reach it, go on with: ${command('link')}`
        : `Nothing answers at ${address} on this machine.`,
    );
  });
  await waitForModel(step, saved, machine);
  /** The part, last of all: the server is up and its admin has their links, whatever comes of it. */
  const bringPart = async () => {
    if (stays !== null) {
      throw new CliError(
        `${stays}\n\nOne Brain itself is up at ${address}. Once that is mended, this takes the orchestration part off this machine: ${command('up')} --without orchestration${await partStands('.').catch(() => '')}`,
      );
    }
    const mended = `\n\nOne Brain itself is up at ${address}. Once that is mended, this`;
    if (ends) {
      // The part is off this machine by now. What it saved stays in the memory.
      const last = stepper(
        say,
        compose,
        `${mended} ends them: ${command('up')} --without orchestration`,
      );
      const left = await last('Ending the keys of the orchestration part to the memory', [], () =>
        part.forget(setup, saved),
      );
      if (left > 0) {
        say(
          `  ${left === 1 ? '1 key of its agent pulse that this command did not make still works' : `${left} keys of its agent pulse that this command did not make still work`}: \`onebrain admin keys list pulse\` shows ${left === 1 ? 'it' : 'them'}, and \`onebrain admin keys revoke pulse <key id>\` ends one.`,
        );
      }
    }
    const { orchestration: its } = saved;
    if (!its || !has) return;
    const after = `${mended} tries the orchestration part again: ${command('up')}`;
    const own = stepper(say, compose, after, () => partStands(' until then.'));
    say('');
    const place = adds ?? (await checkPart(own));
    if (!adds) await getPart(own); // the run that adds it has it from before its first change
    const at = orchestrationAddress(place.at);
    if (board !== at) {
      // The API was started with another address of the part, or with none: this machine has a new
      // name on the tailnet, or the run that added the part ended before it had a place.
      board = at;
      // The API starts again here, so a failure does not say that One Brain is up.
      const told = stepper(
        say,
        compose,
        `\n\nOne Brain may not answer until that is mended. This starts it again, and tries the orchestration part: ${command('up')}`,
        () => partStands(' until then.'),
      );
      await told(`Telling One Brain that the orchestration part is at ${at}`, ['api'], async () => {
        save();
        await must(compose('up', '--detach', '--no-deps', '--force-recreate', 'api'));
        await waitFor('api', 3, machine, () => answersIn(compose, 'api', API_READY));
      });
    }
    // Before it starts, so that its first save finds the keys.
    const first = await own('Giving the orchestration part its folders in the memory', [], () =>
      part.remember(setup, saved),
    );
    await part.start(own, saved, place);
    its.at = place.at;
    save();
    say(
      `\nThe orchestration part is at ${at}, for ${its.owner} on a phone or computer of their own.`,
    );
    if (first) {
      say('Its tickets and pages are saved in the folders linear and pages of your memory.');
    }
  };

  say(`\nOne Brain ${saved.version} runs at ${address}.`);
  if (saved.domain === null) {
    say(
      `It answers on this machine alone: every agent here can use it. A team needs a domain, as sign-in links and keys must not travel over plain http: ${command('up')} --domain brain.example.com`,
    );
  }
  if (tailnet) {
    say('It answers on your tailnet alone: every machine that connects needs Tailscale.');
  }
  if (saved.backup.kind === 'folder') {
    say(
      `Backups go to ${saved.backup.path}, on this machine. Copy them to another one, or use --backup s3://bucket.`,
    );
  }
  if (saved.ready) {
    say(`A new link to the admin page: ${command('link')}`);
    await bringPart();
    return 0;
  }
  const [connect, page] = await step('Making your links', [], async () => [
    await makeLink(compose, saved, 'connect'),
    await makeLink(compose, saved, 'page'),
  ]);
  saved.ready = true;
  save();
  say(`
Connect your own machine. Run this on it, once, within 7 days:
  ${SELF} connect '${connect}'
Open the admin page, once, within 15 minutes. ${command('link')} prints a new link:
  ${page}
Invite the others there, under People and groups: each gets a connect link of their own.`);
  await bringPart();
  return 0;
}
