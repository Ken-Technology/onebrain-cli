import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { type CliClient, type Io, RenewalNeeded } from './client.ts';
import { clock } from './hook.ts';

/** D32: context gives up 3,000 ms after the process started, recall sooner (recall-ask.ts). */
export const CONTEXT_BUDGET_MS = 3_000;

/**
 * The CLI's entry, which the hooks `onebrain init` writes and the background jobs start:
 * src/index.ts where Node runs the sources, dist/index.js in the npm package, whose build turns
 * each .ts file into a .js one.
 */
export const CLI = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './index.ts' : './index.js', import.meta.url),
);

/**
 * Starts `onebrain whoami` in a process of its own, the way the hooks start the CLI, and does not
 * wait: it refreshes the sign-in under the shared lock with its own 20 s budget, and the next
 * prompt reads the new token from the store. Tests replace `start`.
 */
export const refresher = {
  start: (): void => {
    const child = spawn(process.execPath, [CLI, 'whoami'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {}); // could not start: the next hook call tries again
    child.unref();
  },
};

/**
 * Runs `work` and prints what it answers, or nothing: on any error, and when the budget runs out.
 * Every request goes through one fetch that is aborted then, and a keychain read is killed then,
 * so no open request or helper keeps the process alive. Always answers 0: a slow or down One
 * Brain never blocks a session or a prompt (a prompt hook that exits 2 blocks the prompt in Claude
 * Code). Nothing goes to stderr: a hook's stderr can
 * reach the person, and an error message could hold what the server said. The sign-in is never
 * refreshed here: the shared refresh lock can be held for 15 s and a timer cannot stop that wait,
 * and an abort could cut a token exchange off after the issuer rotated the refresh token. A login
 * that needs a refresh starts one refresher instead.
 */
export async function failOpen(
  io: Io,
  budgetMs: number,
  work: (client: (options?: { needWorkspace?: boolean }) => Promise<CliClient>) => Promise<string>,
): Promise<number> {
  const left = Math.max(0, budgetMs - (performance.now() - clock.startedAt));
  const controller = new AbortController();
  const bounded = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, signal: controller.signal })) as typeof fetch;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, left);
  });
  try {
    // Never a 503 busy again either, the workspace lookup included: its Retry-After does not fit
    // the budget.
    const client = (options: { needWorkspace?: boolean } = {}) =>
      io.client({
        ...options,
        fetch: bounded,
        signal: controller.signal,
        renew: false,
        retryBusy: false,
        retryLookup: false,
      });
    const out = await Promise.race([work(client), late]);
    if (out && !controller.signal.aborted) io.stdout(out);
  } catch (error) {
    // Fail open: print nothing.
    if (error instanceof RenewalNeeded) {
      try {
        refresher.start();
      } catch {}
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return 0;
}
