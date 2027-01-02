import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';

// What the tests that run a real image in Docker share.

/**
 * The limit of each test and hook in those tests. On a loaded machine the Docker daemon stalls for
 * minutes at a time, and tests that take 10 to 40 seconds took many times that (DEV-26797).
 * They call docker synchronously, so a limit never stops one: Vitest reads the clock once the work
 * is done, and a tight limit only fails a test that passed.
 */
export const RESTIC_MS = 900_000;

const PULL_MS = 360_000;

/**
 * Pulls the image when the daemon lacks it. Else the block's first docker run pulls it, which on a
 * CI runner took most of the first test's time (DEV-22022).
 */
export function pullOnce(docker: string, image: string): void {
  if (spawnSync(docker, ['image', 'inspect', image], { stdio: 'ignore' }).status === 0) return;
  try {
    execFileSync(docker, ['pull', '--quiet', image], { stdio: 'pipe', timeout: PULL_MS });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim();
    throw new Error(
      `docker could not pull ${image} within ${PULL_MS / 1000} s: ${stderr || String(error)}`,
    );
  }
}

/**
 * Deletes a block's directory. restic writes its repositories as the container's user, which a
 * Docker that remaps users maps to another host user than the test's, and the
 * test's user may not be allowed to delete what it wrote: a container does it.
 */
export function wipe(docker: string, image: string, dir: string): void {
  execFileSync(docker, [
    'run',
    '--rm',
    '--entrypoint',
    'find',
    '-v',
    `${dir}:/wipe`,
    image,
    '/wipe',
    '-mindepth',
    '1',
    '-delete',
  ]);
  rmSync(dir, { recursive: true, force: true });
}
