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
  Web?: Record<
    string,
    { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }
  >;
  /** The ports that Funnel opens to the internet. */
  AllowFunnel?: Record<string, boolean>;
  /** The same for each `tailscale serve` that a terminal holds open. */
  Foreground?: Record<string, Served>;
};

/** The server's own https port on the tailnet. */
export const HTTPS = 443;
const local = (port: number) => `http://127.0.0.1:${port}`;
/** The root of a port alone: another program may have a path of its own there. */
const root = (port: number) => [`--https=${port}`, '--set-path=/'];
/** What the root of today's name says for the moment in which a former name's entry goes (`remove`). */
const MOVED = 'text:This address has moved.';
const address = ({ domain, port }: { domain: string; port: number }) =>
  `https://${domain}${port === HTTPS ? '' : `:${port}`}`;

const unread = () =>
  new CliError(
    'Tailscale answers something that this command cannot read. Is it up to date? This shows its version: tailscale version',
  );
const isMap = (one: unknown): one is Record<string, unknown> =>
  typeof one === 'object' && one !== null && !Array.isArray(one);
/** What Tailscale printed as JSON. Any other text is a Tailscale too old for this, or another program. */
function read<T extends object>(stdout: string): T {
  let said: unknown;
  try {
    said = JSON.parse(stdout || 'null') ?? {};
  } catch {
    throw unread();
  }
  if (!isMap(said)) throw unread();
  return said as T;
}

/** Each entry of what Tailscale leaves out when it is empty. Anything else in its place is not read. */
const each = (map: unknown, is: (entry: unknown) => boolean) =>
  map === undefined || (isMap(map) && Object.values(map).every(is));
const textOrNone = (one: unknown) => one === undefined || typeof one === 'string';
/**
 * Whether an answer is built as the lines below read it. One that is not says nothing of what is
 * served: read as it comes, a port that is no entry would count as a port that nothing has.
 */
function isServed(said: unknown, session = false): said is Served {
  if (!isMap(said)) return false;
  // A name whose last handler went may be left with none.
  const handlers = (all: unknown) =>
    all === null || each(all, (to) => isMap(to) && [to.Proxy, to.Path, to.Text].every(textOrNone));
  return (
    each(said.TCP, (port) => isMap(port) && textOrNone(port.TCPForward)) &&
    each(said.Web, (site) => isMap(site) && handlers(site.Handlers)) &&
    each(said.AllowFunnel, (open) => typeof open === 'boolean') &&
    // One that Tailscale lists with nothing has nothing (sessionsOf).
    (session || each(said.Foreground, (one) => one === null || isServed(one, true)))
  );
}

/**
 * `must`: something is written down as served, so a machine without the command is no answer. Nor is
 * one without a word: Tailscale prints what it serves, also when that is nothing. On an answer that
 * does not say, nothing is published, taken off or forgotten.
 */
async function look(run: Run, must = false): Promise<Served> {
  const { code, stdout, stderr } = await run('serve', 'status', '--json');
  if (code === 127 && !must) return {}; // there is no Tailscale here
  if (code === 0) {
    if (!stdout.trim()) throw unread();
    const served = read<Served>(stdout);
    if (!isServed(served)) throw unread();
    return served;
  }
  throw new CliError(
    `Tailscale does not say what it serves. Is it running?\n${lastLines(stderr, 5)}`,
  );
}

/** Each `tailscale serve` that a terminal holds open. One that Tailscale lists with nothing has nothing. */
const sessionsOf = (served: Served): Served[] =>
  Object.values(served.Foreground ?? {}).filter((one) => one !== null);

/**
 * Where the root of a port leads under a name. An entry whose port Tailscale does not listen at leads
 * nowhere (`remove` leaves one): `written` asks for that one too, as Tailscale still has it.
 */
function rootOf(served: Served, domain: string, port: number, written = false): string | null {
  for (const { TCP, Web } of [served, ...sessionsOf(served)]) {
    const forward = TCP?.[port]?.TCPForward;
    if (forward) return `tcp://${forward}`;
    const handler = (written || TCP?.[port]) && Web?.[`${domain}:${port}`]?.Handlers?.['/'];
    if (!handler) continue;
    if (`text:${handler.Text}` === MOVED) return MOVED;
    return handler.Proxy ?? handler.Path ?? 'something else';
  }
  return null;
}

/** Throws unless the root of that port is free, or `ours` says that where it leads is the caller's. */
function mustBeFree(
  served: Served,
  domain: string,
  port: number,
  ours: (now: string) => boolean,
): void {
  const sessions = sessionsOf(served);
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

/** The name in what `tailscale status --json` says of this machine, without its last dot. */
function nameIn(self: unknown): string | null {
  if (self === undefined || self === null) return null;
  const name = isMap(self) ? (self.DNSName ?? '') : null;
  if (typeof name !== 'string') throw unread();
  return name.replace(/\.$/, '') || null;
}

/** This machine's full name on its tailnet, once Tailscale runs here and may have a certificate. */
export async function tailnetName(run: Run, why: string): Promise<string> {
  const { code, stdout } = await run('status', '--json');
  const { BackendState, Self, CertDomains } = read<{
    BackendState?: unknown;
    Self?: unknown;
    CertDomains?: unknown;
  }>(code === 0 ? stdout : '');
  if (BackendState !== 'Running') {
    throw new CliError(
      `${why}, and Tailscale does not run on this machine. Install it and sign in, then run this again: https://tailscale.com/download`,
    );
  }
  const name = nameIn(Self);
  if (CertDomains != null && !Array.isArray(CertDomains)) throw unread();
  if (!name || !CertDomains?.includes(name)) {
    throw new CliError(
      'Your tailnet gives no certificates yet. An admin of it switches on MagicDNS and HTTPS Certificates here, then run this again: https://login.tailscale.com/admin/dns',
    );
  }
  return name;
}

// What a command tells Tailscale it writes down first, beside the server's files, with where that
// leads. Only what is written there, and still leads to the same place, is the server's to take off
// again. A port alone does not say whose an entry is: any program of this machine can be published at
// one that the server had, or will have. The same goes for a part beside the server, at its own ports.

const TOLD_FILE = 'tailnet.json';
/** What a command had Tailscale serve at the root of a port, under a name, until one took it off. */
type Told = { domain: string; port: number; to: string };
const same = (one: Told, other: Told) =>
  one.domain === other.domain && one.port === other.port && one.to === other.to;

/** Null for what is not there, or is damaged: nothing can be told from it then. */
const quiet = <T>(read: () => T | null): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

/** All that is written down in a folder: the server's own address first, then the rest in `also`. */
const told = (dir: string): Told[] =>
  quiet(() => {
    const { also, ...first } = JSON.parse(readFileSync(join(dir, TOLD_FILE), 'utf8')) as Told & {
      also?: Told[];
    };
    return [first, ...(Array.isArray(also) ? also : [])]
      .filter(
        (one) =>
          typeof one?.domain === 'string' &&
          Number.isInteger(one.port) &&
          typeof one.to === 'string',
      )
      .map(({ domain, port, to }) => ({ domain, port, to }));
  }) ?? [];
/** A server with its own address alone has the file that it always had. No file says nothing. */
function write(dir: string, [first, ...also]: Told[]): void {
  if (!first) {
    rmSync(join(dir, TOLD_FILE), { force: true });
    return;
  }
  const content = `${JSON.stringify(also.length ? { ...first, also } : first)}\n`;
  writeServer(dir, { [TOLD_FILE]: { content, secret: false } });
}
/** One address at a port under a name: what was written down for that one before is not told any more. */
const tell = (dir: string, entry: Told) => {
  const here = (one: Told) => one.port === entry.port && one.domain === entry.domain;
  const rest = told(dir).filter((one) => !here(one));
  write(dir, entry.port === HTTPS ? [entry, ...rest] : [...rest, entry]);
};
const forget = (dir: string, gone: (one: Told) => boolean) => {
  const all = told(dir);
  const stay = all.filter((one) => !gone(one));
  if (!stay.length || stay.length < all.length) write(dir, stay);
};

/** The settings in a folder, the ones that ran before a change there that was cut off, and `also`. */
const known = (dir: string, also: (Saved | null)[]): Saved[] =>
  [quiet(() => readSettings(dir)), quiet(() => keptSettings(dir)), ...also].filter(
    (one): one is Saved => one !== null,
  );

/** Addresses on the tailnet with one owner: the server's own, or those of a part beside it. */
type Side = {
  /** Its https ports there. */
  ports: number[];
  /** The names it has or had there, as far as anything but the note says. */
  names: string[];
  /** Where an entry of its own leads, by what is known of it. */
  leads: string[];
};

/** The server of a folder. `also` are settings that are not in it: the ones a run is about to write. */
const serverSide = (dir: string, also: (Saved | null)[] = []): Side => {
  const all = known(dir, also);
  return {
    ports: [HTTPS],
    names: all.map((one) => one.domain).filter((name): name is string => onTailnet(name)),
    leads: all.map((one) => local(one.port)),
  };
};

/** Every name that it has, had, or was published under. */
const namesOf = (dir: string, { ports, names }: Side): string[] => [
  ...new Set([
    ...names,
    ...told(dir)
      .filter((one) => ports.includes(one.port))
      .map((one) => one.domain),
  ]),
];
/** Whether a command wrote down that it told Tailscale of one of these ports. Asks nobody. */
export const wroteDownAt = (dir: string, ports: number[]): boolean =>
  told(dir).some((one) => ports.includes(one.port));
const wroteDown = (dir: string, { ports }: Side) => wroteDownAt(dir, ports);

/**
 * Whether Tailscale may have something of the server in a folder. It is asked only then: a server that
 * never had a name on a tailnet makes no call to it at all.
 */
export const mayBeOnTailnet = (dir: string, also: (Saved | null)[] = []): boolean =>
  namesOf(dir, serverSide(dir, also)).length > 0;

/** The root of a port under a name that the server or a part has or had, as Tailscale serves it now. */
export type Root = {
  domain: string;
  /** The https port on the tailnet. */
  port: number;
  /** Where it leads. */
  to: string;
  /**
   * `ours`: a command put it there, and it leads where that one wrote down. `unsure`: it leads where
   * the server or the part is, and nothing says who put it there. `other`: another program's.
   */
  whose: 'ours' | 'unsure' | 'other';
};

/**
 * What of Tailscale's is the server's in `dir`, or a part's: the one place that decides it, for every
 * command. It goes by what a command wrote down when it told Tailscale, by what Tailscale serves now,
 * and for what nothing wrote down by the names and ports that the settings know.
 */
function rootsOf(dir: string, served: Served, side: Side): Root[] {
  const wrote = told(dir);
  return side.ports.flatMap((port) =>
    namesOf(dir, side).flatMap((domain): Root[] => {
      const to = rootOf(served, domain, port);
      if (to === null) return [];
      const ours = wrote.some((one) => same(one, { domain, port, to }));
      return [
        { domain, port, to, whose: ours ? 'ours' : side.leads.includes(to) ? 'unsure' : 'other' },
      ];
    }),
  );
}

type Seen = { served: Served; roots: Root[] };
/**
 * The same, read from Tailscale now. Nothing, and no call, for what was never on a tailnet. What wrote
 * down an address there needs Tailscale's answer: this throws without it.
 */
async function see(run: Run, dir: string, side: Side): Promise<Seen> {
  if (!namesOf(dir, side).length) return { served: {}, roots: [] };
  const served = await look(run, wroteDown(dir, side));
  return { served, roots: rootsOf(dir, served, side) };
}

/** What Tailscale serves of the server in `dir` now, at the https port of each name it has or had. */
export const serverRoots = async (
  run: Run,
  dir: string,
  also: (Saved | null)[] = [],
): Promise<Root[]> => (await see(run, dir, serverSide(dir, also))).roots;

/** Whether the root of a port is the caller's own, as `rootsOf` says, and leads to `to` if given. */
const isOwn = (roots: Root[], domain: string, port: number, to?: string) => (now: string) =>
  roots.some(
    (one) => one.domain === domain && one.port === port && one.to === now && one.whose === 'ours',
  ) &&
  (to === undefined || now === to);

const otherName = (name: string, domain: string) =>
  `This machine is ${name} on its tailnet, and not ${domain}.`;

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
  if (name !== domain) throw new CliError(otherName(name, domain));
  const served = await look(run);
  const roots = rootsOf(dir, served, serverSide(dir, [saved, ...also]));
  mustBeFree(served, domain, HTTPS, isOwn(roots, domain, HTTPS));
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
const publish = (run: Run, port: number, to: number): Promise<void> =>
  change(run, '--bg', `--https=${port}`, local(to));

// Tailscale's own command changes what this machine serves under the name it has today, and under no
// other. After the machine got a new name, an entry under the old one is out of its reach, and what the
// command takes off instead is whatever has that port under the new name. So nothing here goes by the
// command alone: an entry comes off under the name that was written down with it, or not at all.

/** What is still on the tailnet though it was to go, in full: with what takes it off by hand. */
export class Stays extends CliError {}

/** This machine's name on its tailnet today, without its last dot. */
async function nameNow(run: Run): Promise<string | null> {
  const { code, stdout } = await run('status', '--json');
  return nameIn(read<{ Self?: unknown }>(code === 0 ? stdout : '').Self);
}

/**
 * Null when `domain` is the name that this machine has on its tailnet today. Else why nothing can be
 * published under it: Tailscale would put it under today's name, with a note here that says the other.
 */
export async function notNamed(run: Run, domain: string): Promise<string | null> {
  const name = await nameNow(run).catch(() => null);
  if (name === domain) return null;
  return name
    ? otherName(name, domain)
    : 'Tailscale does not say which name this machine has on your tailnet.';
}

const RESET =
  'This takes off everything that this machine serves on your tailnet, of other programs too: tailscale serve reset';
/** For a person: the command that takes a root off. `now` is this machine's name today. */
const byHand = ({ domain, port }: Root, now: string | null) =>
  domain === now ? `This takes it off: tailscale serve ${root(port).join(' ')} off` : RESET;
/** The same, for a root that a command found still there. */
export const offByHand = async (run: Run, one: Root): Promise<string> =>
  byHand(one, await nameNow(run).catch(() => null));

/**
 * For a person, after `problem` kept the server's own address on the tailnet: the command that takes
 * it off under the name of today. What stays under a name that the machine had before says its own.
 */
export const serverOffByHand = (problem: Error): string =>
  problem instanceof Stays
    ? ''
    : `\nThis takes it off: tailscale serve ${root(HTTPS).join(' ')} off`;

/** For a person to read: an entry that may be the server's, and that no command takes off. */
const notSure = (one: Root, now: string | null) =>
  `Port ${one.port} of ${one.domain} leads to ${one.to} on your tailnet, and nothing says that this server put it there: it is left as it is. ${
    one.domain === now
      ? `When no other program of yours needs it, this takes it off: tailscale serve ${root(one.port).join(' ')} off`
      : now === null
        ? 'This shows it: tailscale serve status'
        : `This machine is ${now} there now, and Tailscale takes nothing off under a name it had before. ${RESET}`
  }`;
/** The same for an entry of a former name that leads nowhere any more, and that Tailscale keeps. */
const keptByTailscale = (one: Root, now: string) =>
  `${address(one)} leads nowhere any more, and Tailscale still has it written down: this machine is ${now} on your tailnet now, and nothing is taken out under a name it had before. It leads to ${one.to} again as soon as this machine serves anything at port ${one.port} of your tailnet. ${RESET}`;
/** And for one that leads on, because the address of today's name has its port and stays. */
const besideOurs = (one: Root, now: string) =>
  `${address(one)} still leads to ${one.to} on your tailnet: this machine is ${now} there now, and Tailscale takes nothing off under a name it had before. ${RESET}`;
const stillLeads = (one: Root, now: string) =>
  `${address(one)} still leads to ${one.to}, and was not taken off your tailnet: this machine is ${now} there now, and Tailscale takes nothing off under a name it had before while port ${one.port} serves something else under the new one. Free that port under the new name and run this again. Or: ${RESET}`;

/** Whether anything but `own` keeps a port open under a name: it would stay open for every name. */
function hasMore(served: Served, name: string, port: number, own: Root | undefined): boolean {
  const at = `${name}:${port}`;
  const sessions = sessionsOf(served);
  if ([served, ...sessions].some((one) => one.AllowFunnel?.[at])) return true;
  if (sessions.some((one) => one.TCP?.[port] || one.Web?.[at])) return true;
  const paths = Object.keys(served.Web?.[at]?.Handlers ?? {});
  return paths.some((path) => path !== '/' || !own);
}

/**
 * Takes each of these roots that is this side's off the tailnet, but for the ones that `stays` names.
 * Answers the ones it took off, the one of today's name last. `left` hears of what stays there: an entry
 * that cannot be told to be this side's, and one of a former name, which Tailscale keeps.
 *
 * An entry of a former name comes off with its port: Tailscale listens at one for as long as today's name
 * has an entry there. When it has none, a line that the address moved goes there for a moment, and off
 * again. When another program has that port under today's name, this throws, and says what is left. The
 * entry itself stays written down, by Tailscale and here: it leads again once the port is open again,
 * and is this side's to take off then.
 */
async function remove(
  run: Run,
  dir: string,
  side: Side,
  { served, roots }: Seen,
  stays: (one: Root) => Promise<boolean>,
  left?: (line: string) => void,
): Promise<Root[]> {
  const kept: Root[] = [];
  const goes: Root[] = [];
  for (const one of roots) {
    if (one.whose === 'ours') ((await stays(one)) ? kept : goes).push(one);
  }
  const unsure = roots.filter((one) => one.whose === 'unsure');
  // Asked only when there is something to take off or to name: the command for it goes by the name.
  const now = goes.length || unsure.length ? await nameNow(run) : null;
  for (const one of unsure) left?.(notSure(one, now));
  const off: Root[] = [];
  const offHere: Root[] = [];
  const refused = (one: Root) => (error: Error) => {
    throw new CliError(
      `Tailscale did not take ${address(one)} off your tailnet, where it leads to ${one.to}:\n${error.message}`,
    );
  };
  for (const port of new Set(goes.map((one) => one.port))) {
    const all = goes.filter((one) => one.port === port);
    const here = all.find((one) => one.domain === now);
    const away = all.filter((one) => one !== here);
    if (now === null) {
      const [one] = away as [Root];
      throw new Stays(
        `Tailscale does not say which name this machine has on your tailnet, so ${address(one)} was not taken off it, where it leads to ${one.to}. Is Tailscale running, and signed in? Then run this again.`,
      );
    }
    if (here) {
      await change(run, ...root(port), 'off').catch(refused(here));
      offHere.push(here);
    }
    const [first] = away;
    if (first) {
      // The address of today's name goes on, and has the port: what leads elsewhere beside it is said.
      const goesOn = kept.find((one) => one.port === port && one.domain === now);
      if (goesOn) {
        for (const one of away) if (one.to !== goesOn.to) left?.(besideOurs(one, now));
        continue;
      }
      if (hasMore(served, now, port, here)) throw new Stays(stillLeads(first, now));
      if (!here) {
        // Written down first, as all that Tailscale is told: a run that is cut off here finds it again.
        write(dir, [...told(dir), { domain: now, port, to: MOVED }]);
        await change(run, '--bg', ...root(port), MOVED).catch(refused(first));
        await change(run, ...root(port), 'off').catch(refused(first));
      }
      const after = await look(run, true);
      for (const one of away) {
        if (rootOf(after, one.domain, port) !== null) throw new Stays(stillLeads(one, now));
        off.push(one);
        left?.(keptByTailscale(one, now));
      }
    }
    if (here && here.to !== MOVED) off.push(here);
  }
  // Only now: a run that is cut off before this still finds what it wrote. What Tailscale has no entry
  // for any more is forgotten, and so is what just came off under today's name.
  forget(
    dir,
    (one) =>
      side.ports.includes(one.port) &&
      (one.to === MOVED ||
        offHere.some((root) => same(one, root)) ||
        rootOf(served, one.domain, one.port, true) !== one.to),
  );
  return off;
}

/** The name of the last of them, for the commands that say one address. */
const nameOf = (off: Root[]): string | null => off.at(-1)?.domain ?? null;

/**
 * For a server that stops, or whose Caddy is not at its port: what `up` put on the tailnet of the server
 * in `dir` leaves it, where it would lead to whatever takes that port next. Also after a change that was
 * cut off, whatever the settings in the folder say by now. Answers the name it took off, or null for
 * none, and throws when Tailscale refuses. `left` hears of an entry that may be the server's and stays.
 */
export async function takeOff(
  run: Run,
  dir: string,
  left?: (line: string) => void,
): Promise<string | null> {
  const side = serverSide(dir);
  if (!namesOf(dir, side).length) return null;
  return nameOf(await remove(run, dir, side, await see(run, dir, side), async () => false, left));
}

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
  const side = serverSide(dir, [to, ...also]);
  const seen = await see(run, dir, side);
  const goes = onTailnet(to.domain) ? to.domain : null;
  // Another program took the name since the first look: the server cannot have it.
  const theirs = seen.roots.find((one) => one.domain === goes && one.whose !== 'ours');
  if (theirs) throw taken(theirs.domain, HTTPS, theirs.to);
  const stays = async (one: Root) =>
    one.domain === goes && one.to === local(to.port) && (await holds(to.port));
  return nameOf(await remove(run, dir, side, seen, stays, left));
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
  const roots = rootsOf(dir, served, serverSide(dir, [to]));
  mustBeFree(served, domain, HTTPS, isOwn(roots, domain, HTTPS, local(to.port)));
  tell(dir, { domain, port: HTTPS, to: local(to.port) });
  await publish(run, HTTPS, to.port);
}

/** An address that a command of a folder put on the tailnet. `sure`: Tailscale says that it is there. */
export type Open = Told & { address: string; sure: boolean };

/**
 * For the last look of a command (last-look.ts): what the folder wrote down at these ports and still
 * leads there. One question for all of them, and none where nothing is written down. Where Tailscale
 * gives no answer that can be read, all that is written down may still be there.
 */
export async function stillOpen(run: Run, dir: string, ports: number[]): Promise<Open[]> {
  const wrote = told(dir).filter((one) => ports.includes(one.port) && one.to !== MOVED);
  if (!wrote.length) return [];
  const served = await look(run, true).catch(() => null);
  return wrote
    .filter((one) => served === null || rootOf(served, one.domain, one.port) === one.to)
    .map((one) => ({ ...one, address: address(one), sure: served !== null }));
}

// A part beside the server that has https ports of its own on the tailnet. What it is told there is
// written into the folder of the server it belongs to, and judged as the server's own address is.

/** Its https ports, the port of this machine they all lead to, and the names it is known to have had. */
export type Part = { ports: number[]; to: number; names: (string | null | undefined)[] };
const partSide = ({ ports, to, names }: Part, at?: string): Side => ({
  ports,
  names: [...names, at].filter((name): name is string => !!name),
  leads: [local(to)],
});

/** Whether Tailscale may have something of the part: it is asked only then. */
export const partMayBeOnTailnet = (dir: string, part: Part): boolean =>
  namesOf(dir, partSide(part)).length > 0;

/** What Tailscale serves at the part's ports now, and whose each is. No call for one that was never there. */
export const partRoots = async (run: Run, dir: string, part: Part): Promise<Root[]> =>
  (await see(run, dir, partSide(part))).roots;

/** Before anything of it is made: each of its ports is free under `at`, or leads to what it put there. */
export async function mayPublishPart(run: Run, dir: string, part: Part, at: string): Promise<void> {
  const served = await look(run);
  const roots = rootsOf(dir, served, partSide(part, at));
  for (const port of part.ports) mustBeFree(served, at, port, isOwn(roots, at, port));
}

/** Has each of its ports lead to it under `at`, this machine's name today. Each is written down first. */
export async function publishPart(run: Run, dir: string, part: Part, at: string): Promise<void> {
  const served = await look(run);
  const roots = rootsOf(dir, served, partSide(part, at));
  const to = local(part.to);
  for (const port of part.ports) mustBeFree(served, at, port, isOwn(roots, at, port, to));
  for (const port of part.ports) {
    tell(dir, { domain: at, port, to });
    await publish(run, port, part.to);
  }
}

/**
 * Takes what was put on the tailnet of the part off it, as the folder says. Answers the addresses that
 * it took off, and throws when one of them stays. `left` hears of what may be the part's and stays.
 */
export async function takeOffPart(
  run: Run,
  dir: string,
  part: Part,
  left?: (line: string) => void,
): Promise<string[]> {
  const side = partSide(part);
  if (!namesOf(dir, side).length) return [];
  const off = await remove(run, dir, side, await see(run, dir, side), async () => false, left);
  return off.map(address);
}
