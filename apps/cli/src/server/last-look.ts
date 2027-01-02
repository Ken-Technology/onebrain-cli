import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CliError, type Io } from '../client.ts';
import { serverDir } from './dir.ts';
import { composeIn, docker, type Run } from './docker.ts';
import { LOOK_WAIT, orchestration, PART_PORTS } from './orchestration.ts';
import { program } from './program.ts';
import { commandFor, folderOf, lookHere, settingsIn } from './servers.ts';
import { caddyHolds, HTTPS, type Open, stillOpen } from './tailnet.ts';
import type { Around } from './up.ts';

// The last look of every `onebrain server` command. A tailnet address leads to a port of this
// machine; once One Brain lets go of it, any program may take it. So a command never ends on that
// silently, and `status` never ends well. Each address is judged by its own port (systemd may lose
// one alone). Tailscale is asked only where tailnet.json says something was published, once, for 10
// s. A command that ended before knowing its server and named a folder also asks Docker.

/**
 * The server folder a command found (`findServer`). Without --dir it is the running server's, which
 * after a restore may be another folder than the arguments name.
 */
export type Found = { dir?: string };

/** A folder that may hold a server's files, and what restores put in it. */
function withRestored(folder: string): string[] {
  const inside = existsSync(folder)
    ? readdirSync(folder).filter((name) => /^restored-\w+$/.test(name))
    : [];
  return [folder, ...inside.map((name) => join(folder, name))];
}

/**
 * Folders that may hold a server's files: the found one and those restores put in it, else the
 * named one. With --dir that may not be the running server, so Docker is asked for it too.
 */
async function foldersOf(args: string[], home: string, found: Found, run: Run): Promise<string[]> {
  if (found.dir) return withRestored(folderOf(found.dir));
  const { dir } = parseArgs({ args, options: { dir: { type: 'string' } }, strict: false }).values;
  if (typeof dir !== 'string') return withRestored(serverDir(home));
  const given = serverDir(home, dir);
  const here = await lookHere(run, given, { alone: false }).catch(() => null);
  const runs = here?.named ? [folderOf(here.named.files)] : [];
  return [...new Set([given, ...runs])].flatMap(withRestored);
}

const and = (all: string[]) => all.join(' and ');

/** A line for each address that is on the tailnet with nothing of One Brain behind it, or wider than it. */
async function openEnds(args: string[], io: Io, around: Around, found: Found): Promise<string[]> {
  const run = docker(io.env);
  const tailscale = program('tailscale', io.env, LOOK_WAIT);
  const lines: string[] = [];
  for (const folder of await foldersOf(args, io.home, found, run)) {
    const open = await stillOpen(tailscale, folder, [HTTPS, ...PART_PORTS]);
    if (!open.length) continue;
    const saved = settingsIn(folder);
    const command = (name: string) => commandFor(name, folder, io.home);
    const still = (all: { sure: boolean }[]) =>
      all.every((one) => one.sure)
        ? `${all.length > 1 ? 'are' : 'is'} still`
        : 'may still be (Tailscale does not say)';
    for (const one of open.filter((one) => one.port === HTTPS)) {
      const [, port] = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(one.to) ?? [];
      // Docker's word that Caddy has the port, as before the address went there.
      if (!port || (await caddyHolds(composeIn(folder, run), Number(port)))) continue;
      lines.push(
        `${one.address} ${still([one])} on your tailnet, and nothing of One Brain answers there now: it leads to port ${port} of this machine, which any program here can take. This takes it off: ${command('down')} (and this brings the server back: ${command('up')})`,
      );
    }
    const its = open.filter((one) => one.port !== HTTPS);
    if (!its.length) continue;
    const part = orchestration(run, io, around, () => [folder]);
    // Each by the port of this machine that it leads to: systemd may have one of them and not another.
    const held: Open[] = [];
    for (const one of its) if (await part.kept(one.port)) held.push(one);
    /** One line for those of them that something is to be said of. */
    const tell = (some: Open[], what: (them: string, lead: string) => string) => {
      if (!some.length) return;
      const [them, lead] = some.length > 1 ? ['them', 'they lead'] : ['it', 'it leads'];
      const all = `${and(some.map((one) => one.address))}, of the orchestration part, ${still(some)} on your tailnet`;
      lines.push(`${all}, and ${what(them, lead)}`);
    };
    // `up` starts it only for a server that has it, and may have it: one with a domain.
    const back = saved?.orchestration && saved.domain !== null;
    tell(
      its.filter((one) => !held.includes(one)),
      (them, lead) =>
        `nothing of it answers there now: ${lead} to a port of this machine that any program here can take. This takes ${them} off: ${command('down')}${back ? ` (and this brings the part back: ${command('up')})` : ''}`,
    );
    if (saved?.domain === null) {
      tell(
        held,
        (them) =>
          `One Brain itself answers on this machine alone: the part is open wider than the server, which it must never be. This takes ${them} off: ${command('up')}`,
      );
    }
  }
  return lines;
}

/**
 * Runs a command, then looks; findings go last on stderr. The exit code stays, but `status` is not
 * well with such an address. Exit 2 (not understood) skips the look: it asks no program anything.
 */
export async function lastLook(
  args: string[],
  io: Io,
  around: Around,
  work: (found: Found) => Promise<number>,
  isStatus = false,
): Promise<number> {
  const found: Found = {};
  const look = () => openEnds(args, io, around, found).catch(() => []);
  let code: number;
  try {
    code = await work(found);
  } catch (error) {
    if (!(error instanceof CliError) || error.exitCode === 2) throw error;
    const lines = await look();
    if (lines.length) error.message += `\n${lines.join('\n')}`;
    throw error;
  }
  if (code === 2) return code;
  const lines = await look();
  for (const line of lines) io.stderr(`${line}\n`);
  return lines.length && isStatus ? code || 1 : code;
}
