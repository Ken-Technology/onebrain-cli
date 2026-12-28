import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CliError, type Io } from '../client.ts';
import { serverDir } from './dir.ts';
import { composeIn, docker } from './docker.ts';
import { orchestration, PART_PORTS } from './orchestration.ts';
import { program } from './program.ts';
import { commandFor, folderOf, settingsIn } from './servers.ts';
import { caddyHolds, HTTPS, stillOpen } from './tailnet.ts';
import type { Around } from './up.ts';

// The last look of every `onebrain server` command, wherever it ends. An address that a command put on
// the tailnet leads to a port of this machine alone. While One Brain has that port, only One Brain
// answers there. Once it does not (Docker stopped the server, the part's socket is gone), the address
// leads to whatever program of this machine takes the port next. So a command never ends on that
// without a word, and `status` never ends well on it.
//
// It asks Tailscale only where a command wrote down that it put an address there (tailnet.json in the
// server's folder), in one question, and waits 10 seconds for the answer: the command is over, and
// one that gets none says that the address may still be there. A server that never was on a tailnet
// makes no call at all.

/**
 * The server that a command found, for its look: the command writes the folder of its files here as
 * soon as it knows it (`findServer`). Without --dir that is the server this machine runs, which a
 * restore may have put under another folder than the arguments name.
 */
export type Found = { dir?: string };

/**
 * The folders that may hold a server's files: the one of the server that the command worked on, or
 * the one its arguments name when it did not get that far, and what restores put in it.
 */
function foldersOf(args: string[], home: string, found: Found): string[] {
  const { dir } = parseArgs({ args, options: { dir: { type: 'string' } }, strict: false }).values;
  const given = found.dir
    ? folderOf(found.dir)
    : serverDir(home, typeof dir === 'string' ? dir : undefined);
  const inside = existsSync(given)
    ? readdirSync(given).filter((name) => /^restored-\w+$/.test(name))
    : [];
  return [given, ...inside.map((name) => join(given, name))];
}

const and = (all: string[]) => all.join(' and ');

/** A line for each address that is on the tailnet with nothing of One Brain behind it, or wider than it. */
async function openEnds(args: string[], io: Io, around: Around, found: Found): Promise<string[]> {
  const run = docker(io.env);
  const tailscale = program('tailscale', io.env, 10_000);
  const lines: string[] = [];
  for (const folder of foldersOf(args, io.home, found)) {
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
    const all = `${and(its.map((one) => one.address))}, of the orchestration part, ${still(its)} on your tailnet`;
    const [them, lead] = its.length > 1 ? ['them', 'they lead'] : ['it', 'it leads'];
    if (!(await part.kept())) {
      // `up` starts it only for a server that has it, and may have it: one with a domain.
      const back = saved?.orchestration && saved.domain !== null;
      lines.push(
        `${all}, and nothing of it answers there now: ${lead} to a port of this machine that any program here can take. This takes ${them} off: ${command('down')}${back ? ` (and this brings the part back: ${command('up')})` : ''}`,
      );
    } else if (saved?.domain === null) {
      lines.push(
        `${all}, and One Brain itself answers on this machine alone: the part is open wider than the server, which it must never be. This takes ${them} off: ${command('up')}`,
      );
    }
  }
  return lines;
}

/**
 * Runs a command to its end, and then looks. What it finds is said last on stderr, after the command's
 * own words. The exit code stays, but for `status`, which is not well with such an address.
 *
 * A command that was not understood (exit code 2) ends without the look: it did not get to the
 * server, and asks no program of this machine anything.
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
