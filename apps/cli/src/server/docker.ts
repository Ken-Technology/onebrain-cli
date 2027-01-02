import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { CliError } from '../client.ts';

export type Result = { code: number; stdout: string; stderr: string };
/** Runs it to its end, whatever its exit code. */
export type Run = (...args: string[]) => Promise<Result>;

/**
 * The shell's environment for Docker, without ONEBRAIN_KEK (it would beat the server's .env) and
 * COMPOSE_* (another project name would start on new, empty volumes).
 */
const environment = (env: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => name !== 'ONEBRAIN_KEK' && !name.startsWith('COMPOSE_')),
  );

/**
 * The program, or null. Windows: docker.exe on PATH by full path, as a bare name is looked up in
 * the current folder first.
 */
export function dockerFile(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string | null {
  if (platform !== 'win32') return 'docker';
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  const folders = path.split(';').map((folder) => folder.replaceAll('"', ''));
  const files = folders.filter(win32.isAbsolute).map((folder) => win32.join(folder, 'docker.exe'));
  return files.find((file) => exists(file)) ?? null;
}

const notHere = () =>
  new CliError(
    'Docker is not on this machine. Install it, then run this again: https://docs.docker.com/engine/install/',
  );

/**
 * Docker without a shell. Arguments are visible to everyone, so no secrets: those go in env files.
 * With `alone`, Ctrl-C and a closed terminal do not reach the commands, so the run can put things
 * back; `stop` ends the running one.
 */
export const docker =
  (
    env: Record<string, string | undefined>,
    { alone = false, stop }: { alone?: boolean; stop?: AbortSignal } = {},
  ): Run =>
  (...args) =>
    new Promise((resolve, reject) => {
      if (stop?.aborted) return reject(stop.reason);
      const file = dockerFile(env);
      if (file === null) return reject(notHere());
      const child = spawn(file, args, {
        env: environment(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: alone,
      });
      const end = () => {
        try {
          process.kill(-(child.pid as number), 'SIGTERM'); // and what it started
        } catch {} // it ended by itself just now
      };
      stop?.addEventListener('abort', end);
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (part: Buffer) => out.push(part));
      child.stderr.on('data', (part: Buffer) => err.push(part));
      child.on('error', (error: NodeJS.ErrnoException) =>
        reject(error.code === 'ENOENT' ? notHere() : error),
      );
      child.on('close', (code) => {
        stop?.removeEventListener('abort', end);
        if (stop?.aborted) return reject(stop.reason);
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        });
      });
    });

/** `docker compose` on the files in `dir`. */
export const composeIn = (dir: string, run: Run, file = 'compose.yml'): Run => {
  const files = ['compose', '--project-directory', dir, '--file', join(dir, file)];
  return (...args) => run(...files, ...args);
};

/** Compose tells on standard error what it does, and warns, between the lines that say what went wrong. */
const PROGRESS = /^\s*(Container|Network|Volume) \S+\s+\w+\s*$|^time="[^"]*" level=warning /;
/** The last lines of a text, for a person to read. */
export const lastLines = (text: string, count = 20) =>
  text
    .trimEnd()
    .split('\n')
    .filter((line) => !PROGRESS.test(line))
    .slice(-count)
    .join('\n');

export const noAnswer = (stderr: string) =>
  new CliError(
    `Docker does not answer. Is it running, and may this user use it?\n${lastLines(stderr, 5)}`,
  );

/** Its standard output. Anything but exit code 0 is a CliError with the last lines it printed. */
export async function must(running: Promise<Result>): Promise<string> {
  const { code, stdout, stderr } = await running;
  if (code !== 0) {
    // pgBackRest gives its reason on standard output, and Compose may have said something else too.
    const said = [stderr, stdout].map((text) => lastLines(text)).filter(Boolean);
    throw new CliError(said.join('\n') || `Docker ended with ${code}.`);
  }
  return stdout;
}
