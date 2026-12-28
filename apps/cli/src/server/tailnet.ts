import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CliError, type Io } from '../client.ts';
import { lastLines, type Run } from './docker.ts';
import { program } from './program.ts';
import { readSettings, type Saved } from './settings.ts';
import { onTailnet } from './templates.ts';
import { keptSettings } from './way-back.ts';
import { writeServer } from './write.ts';

// A server whose domain is this machine's own name on a tailnet (onTailnet, templates.ts). Tailscale
// holds the https port there, gets the certificate and hands each request on to a port that only this
// machine reaches. Nothing is open to the world, and no DNS record is needed.

/** What this machine serves on its tailnet, as `tailscale serve status --json` says it. */
type Served = {
  TCP?: Record<string, { TCPForward?: string }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string }> }>;
  /** The ports that Funnel opens to the internet. */
  AllowFunnel?: Record<string, boolean>;
  /** The same for each `tailscale serve` that a terminal holds open. */
  Foreground?: Record<string, Served>;
};

const HTTPS = 443;
const local = (port: number) => `http://127.0.0.1:${port}`;
/** The root of a port alone: another program may have a path of its own there. */
const root = (port: number) => [`--https=${port}`, '--set-path=/'];

/** What Tailscale printed as JSON. Any other text is a Tailscale too old for this, or another program. */
function read<T extends object>(stdout: string): T {
  try {
    return (JSON.parse(stdout || 'null') ?? {}) as T;
  } catch {
    throw new CliError(
      'Tailscale answers something that this command cannot read. Is it up to date? This shows its version: tailscale version',
    );
  }
}

/** `must`: something is written down as served, so a machine without the command is no answer. */
async function look(run: Run, must = false): Promise<Served> {
  const { code, stdout, stderr } = await run('serve', 'status', '--json');
  if (code === 127 && !must) return {}; // there is no Tailscale here
  if (code === 0) return read<Served>(stdout);
  throw new CliError(
    `Tailscale does not say what it serves. Is it running?\n${lastLines(stderr, 5)}`,
  );
}

function rootOf(served: Served, domain: string, port: number): string | null {
  for (const { TCP, Web } of [served, ...Object.values(served.Foreground ?? {})]) {
    const forward = TCP?.[port]?.TCPForward;
    if (forward) return `tcp://${forward}`;
    const handler = Web?.[`${domain}:${port}`]?.Handlers?.['/'];
    if (handler) return handler.Proxy ?? handler.Path ?? 'something else';
  }
  return null;
}

/** Where the root of a port on the tailnet leads now, or null when nothing is there. */
export const leadsTo = async (run: Run, domain: string, port: number): Promise<string | null> =>
  rootOf(await look(run), domain, port);

/** Throws when that port leads to something that is not ours. `ours` are ports of this machine. */
export async function mustBeOurs(
  run: Run,
  domain: string,
  port: number,
  ours: number[],
): Promise<void> {
  const ports = (now: string) => ours.some((one) => now === local(one));
  mustBeFree(await look(run), domain, port, ports);
}

/** Throws unless the root of that port is free, or `ours` says that where it leads is the caller's. */
function mustBeFree(
  served: Served,
  domain: string,
  port: number,
  ours: (now: string) => boolean,
): void {
  const sessions = Object.values(served.Foreground ?? {});
  const at = `${domain}:${port}`;
  // Funnel is on for a whole port, and publishing would switch it off for whoever has a path there.
  if ([served, ...sessions].some((one) => one.AllowFunnel?.[at])) {
    throw new CliError(
      `Tailscale Funnel opens port ${port} of ${domain} to the internet. Move what needs that to another port, then run this again. This shows it: tailscale funnel status`,
    );
  }
  const now = rootOf(served, domain, port);
  if (now !== null && !ours(now)) throw taken(domain, port, now);
  // While it runs, nothing else on its port answers: also on a path that is not the root.
  if (sessions.some((one) => one.TCP?.[port] || one.Web?.[at])) {
    throw new CliError(
      `A tailscale serve that runs in a terminal has port ${port} of ${domain}, and nothing else answers there while it does. End it, then run this again.`,
    );
  }
}

function taken(domain: string, port: number, now: string): CliError {
  const what = now.startsWith('tcp:') ? `--tcp=${port}` : root(port).join(' ');
  return new CliError(
    `Port ${port} of ${domain} leads to ${now} already. Free it, then run this again: tailscale serve ${what} off`,
  );
}

/** This machine's full name on its tailnet, once Tailscale runs here and may have a certificate. */
export async function tailnetName(run: Run, why: string): Promise<string> {
  const { code, stdout } = await run('status', '--json');
  const { BackendState, Self, CertDomains } = read<{
    BackendState?: string;
    Self?: { DNSName?: string };
    CertDomains?: string[] | null;
  }>(code === 0 ? stdout : '');
  if (BackendState !== 'Running') {
    throw new CliError(
      `${why}, and Tailscale does not run on this machine. Install it and sign in, then run this again: https://tailscale.com/download`,
    );
  }
  const name = Self?.DNSName?.replace(/\.$/, '');
  if (!name || !CertDomains?.includes(name)) {
    throw new CliError(
      'Your tailnet gives no certificates yet. An admin of it switches on MagicDNS and HTTPS Certificates here, then run this again: https://login.tailscale.com/admin/dns',
    );
  }
  return name;
}

// What `up` tells Tailscale it writes down first, beside the server's files, with where that leads. Only
// what is written there, and still leads to the same place, is the server's to take off again. A port
// alone does not say whose an entry is: any program of this machine can be published at one that the
// server had, or will have.

const TOLD_FILE = 'tailnet.json';
/** What `up` had Tailscale serve of the server in a folder, until a command took it off again. */
type Told = { domain: string; port: number; to: string };

/** Null for what is not there, or is damaged: nothing can be told from it then. */
const quiet = <T>(read: () => T | null): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

const told = (dir: string): Told | null =>
  quiet(() => {
    const { domain, port, to } = JSON.parse(readFileSync(join(dir, TOLD_FILE), 'utf8')) as Told;
    const whole = typeof domain === 'string' && port === HTTPS && typeof to === 'string';
    return whole ? { domain, port, to } : null;
  });
const tell = (dir: string, entry: Told) =>
  writeServer(dir, { [TOLD_FILE]: { content: `${JSON.stringify(entry)}\n`, secret: false } });
const forget = (dir: string) => rmSync(join(dir, TOLD_FILE), { force: true });

/** The settings in a folder, the ones that ran before a change there that was cut off, and `also`. */
const known = (dir: string, also: (Saved | null)[]): Saved[] =>
  [quiet(() => readSettings(dir)), quiet(() => keptSettings(dir)), ...also].filter(
    (one): one is Saved => one !== null,
  );

/** Every name on a tailnet that the server of a folder has, had, or was published under. */
const namesOf = (dir: string, also: (Saved | null)[]): string[] => [
  ...new Set(
    [...known(dir, also).map((one) => one.domain), told(dir)?.domain ?? null].filter(
      (name): name is string => onTailnet(name),
    ),
  ),
];

/**
 * Whether Tailscale may have something of the server in a folder. It is asked only then: a server that
 * never had a name on a tailnet makes no call to it at all.
 */
export const mayBeOnTailnet = (dir: string, also: (Saved | null)[] = []): boolean =>
  namesOf(dir, also).length > 0;

/** The https root of a name that a server has or had, as Tailscale serves it now. */
export type Root = {
  domain: string;
  /** Where it leads. */
  to: string;
  /**
   * `ours`: `up` put it there, and it leads where `up` wrote down. `unsure`: it leads to a port of this
   * server, and nothing says who put it there. `other`: another program's.
   */
  whose: 'ours' | 'unsure' | 'other';
};

/**
 * What of Tailscale's is the server's in `dir`: the one place that decides it, for every command. It goes
 * by the settings in the folder, the ones from before a change that was cut off, what `up` wrote down
 * when it told Tailscale, and what Tailscale serves now. `also` are settings that are not in the folder:
 * the ones a run is about to write, or found there.
 */
function rootsOf(dir: string, served: Served, also: (Saved | null)[] = []): Root[] {
  const wrote = told(dir);
  const ports = known(dir, also).map((one) => one.port);
  return namesOf(dir, also).flatMap((domain): Root[] => {
    const to = rootOf(served, domain, HTTPS);
    if (to === null) return [];
    if (wrote?.domain === domain && wrote.to === to) return [{ domain, to, whose: 'ours' }];
    return [{ domain, to, whose: ports.some((port) => to === local(port)) ? 'unsure' : 'other' }];
  });
}

/**
 * The same, read from Tailscale now. Nothing, and no call, for a server that was never on a tailnet. One
 * that wrote down an address there needs Tailscale's answer: this throws without it.
 */
export const serverRoots = async (
  run: Run,
  dir: string,
  also: (Saved | null)[] = [],
): Promise<Root[]> =>
  mayBeOnTailnet(dir, also) ? rootsOf(dir, await look(run, told(dir) !== null), also) : [];

/** Whether the root of the server's name is its own, as `rootsOf` says, and leads to `port` if given. */
const isServers = (roots: Root[], domain: string, port?: number) => (now: string) =>
  roots.some((one) => one.domain === domain && one.to === now && one.whose === 'ours') &&
  (port === undefined || now === local(port));

/**
 * Before anything is made: the domain is this very machine, and its https port is free or leads to what
 * this server put there. Anything else there is refused here, also at the port the server is to have.
 */
export async function mayPublish(
  run: Run,
  saved: Saved,
  dir: string,
  also: (Saved | null)[] = [],
): Promise<void> {
  const domain = saved.domain as string;
  const name = await tailnetName(run, `${domain} is a name on a tailnet`);
  if (name !== domain) {
    throw new CliError(`This machine is ${name} on its tailnet, and not ${domain}.`);
  }
  const served = await look(run);
  mustBeFree(served, domain, HTTPS, isServers(rootsOf(dir, served, [saved, ...also]), domain));
}

/** Docker's word that Caddy's container has the port of this machine that Tailscale hands on to. */
export async function caddyHolds(compose: Run, port: number): Promise<boolean> {
  const { code, stdout } = await compose('port', 'caddy', '80');
  return code === 0 && stdout.trim() === `127.0.0.1:${port}`;
}

/** Caddy's own word that it answers for the name, through to the API. Asked inside its container. */
export async function caddyAnswers(compose: Run, domain: string): Promise<boolean> {
  const ask = ['wget', '-q', '-O', '/dev/null', '--header', `Host: ${domain}`];
  return (
    (await compose('exec', '--no-TTY', 'caddy', ...ask, 'http://127.0.0.1/healthz')).code === 0
  );
}

async function change(run: Run, ...args: string[]): Promise<void> {
  const { code, stdout, stderr } = await run('serve', ...args);
  if (code === 0) return;
  throw new CliError(
    `${lastLines(`${stdout}\n${stderr}`.trim(), 5)}\nWhen this user may not change what Tailscale serves, allow it once: sudo tailscale set --operator=$USER`,
  );
}

/** Has Tailscale hand an https port of the tailnet on to a port of this machine, also after a restart. */
export const publish = (run: Run, port: number, to: number): Promise<void> =>
  change(run, '--bg', `--https=${port}`, local(to));

/**
 * Takes a port off the tailnet again, when it still leads to `to`: another program may have it now.
 * Answers whether it did.
 */
export async function unpublish(
  run: Run,
  domain: string,
  port: number,
  to: number,
): Promise<boolean> {
  if ((await leadsTo(run, domain, port)) !== local(to)) return false;
  await change(run, ...root(port), 'off');
  return true;
}

/** For a person to read: an entry that may be the server's, and that no command takes off. */
const notSure = ({ domain, to }: Root) =>
  `Port ${HTTPS} of ${domain} leads to ${to} on your tailnet, and nothing says that this server put it there: it is left as it is. When no other program of yours needs it, this takes it off: tailscale serve ${root(HTTPS).join(' ')} off`;

/**
 * Takes each of these roots that is the server's off the tailnet, but for the ones that `stays` names.
 * Answers the name it took off, or null for none. `left` hears of what cannot be told to be the server's.
 */
async function remove(
  run: Run,
  dir: string,
  roots: Root[],
  stays: (one: Root) => Promise<boolean>,
  left?: (line: string) => void,
): Promise<string | null> {
  let off: string | null = null;
  let kept = false;
  for (const one of roots) {
    if (one.whose === 'unsure') left?.(notSure(one));
    if (one.whose !== 'ours') continue;
    if (await stays(one)) {
      kept = true;
      continue;
    }
    await change(run, ...root(HTTPS), 'off').catch((error: Error) => {
      throw new CliError(
        `Tailscale did not take https://${one.domain} off your tailnet, where it leads to ${one.to}:\n${error.message}`,
      );
    });
    off = one.domain;
  }
  // Only now: a run that is cut off before this still finds what it wrote.
  if (!kept) forget(dir);
  return off;
}

/**
 * For a server that stops, or whose Caddy is not at its port: what `up` put on the tailnet of the server
 * in `dir` leaves it, where it would lead to whatever takes that port next. Also after a change that was
 * cut off, whatever the settings in the folder say by now. Answers the name it took off, or null for
 * none, and throws when Tailscale refuses. `left` hears of an entry that may be the server's and stays.
 */
export const takeOff = async (
  run: Run,
  dir: string,
  left?: (line: string) => void,
): Promise<string | null> =>
  mayBeOnTailnet(dir)
    ? remove(run, dir, await serverRoots(run, dir), async () => false, left)
    : null;

/** Whether the tailnet's https port is the server's own, and leads to the port of these settings now. */
export const leadsToServer = async (run: Run, dir: string, saved: Saved): Promise<boolean> =>
  (await serverRoots(run, dir, [saved])).some(
    (one) => one.whose === 'ours' && one.domain === saved.domain && one.to === local(saved.port),
  );

/** `takeOff`, for a command that stops the server of a folder and has no other word with Tailscale. */
export const leaveTailnet = (
  env: Io['env'],
  dir: string,
  left?: (line: string) => void,
): Promise<string | null> => takeOff(program('tailscale', env), dir, left);

/**
 * Before Caddy leaves its port, and before a migration after which nothing goes back: takes what
 * Tailscale serves of this server off the tailnet. `to` are the settings that are written, and `also`
 * the ones that this run found. The address stays only when the server goes on under it, and `holds`
 * says that Caddy has the port it leads to. Answers the name it took off, or null for none.
 */
export async function leave(
  run: Run,
  dir: string,
  to: Saved,
  also: (Saved | null)[],
  holds: (port: number) => Promise<boolean>,
  left?: (line: string) => void,
): Promise<string | null> {
  const roots = await serverRoots(run, dir, [to, ...also]);
  const goes = onTailnet(to.domain) ? to.domain : null;
  // Another program took the name since the first look: the server cannot have it.
  const theirs = roots.find((one) => one.domain === goes && one.whose !== 'ours');
  if (theirs) throw taken(theirs.domain, HTTPS, theirs.to);
  const stays = async (one: Root) =>
    one.domain === goes && one.to === local(to.port) && (await holds(to.port));
  return remove(run, dir, roots, stays, left);
}

/**
 * Has the tailnet's https port lead to the server. Only once `ready` has seen Caddy at its port: before
 * that the port is the API's own, or free for any program of this machine to take. What Tailscale is
 * told is written into `dir` first, so that no entry is ever there without its note.
 */
export async function arrive(
  run: Run,
  dir: string,
  to: Saved,
  ready: () => Promise<void>,
): Promise<void> {
  await ready();
  const domain = to.domain as string;
  const served = await look(run);
  mustBeFree(served, domain, HTTPS, isServers(rootsOf(dir, served, [to]), domain, to.port));
  tell(dir, { domain, port: HTTPS, to: local(to.port) });
  await publish(run, HTTPS, to.port);
}
