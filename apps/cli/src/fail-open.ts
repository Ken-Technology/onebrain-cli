import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { type CliClient, type Io, RenewalNeeded } from './client.ts';
import { clock } from './hook.ts';
import { noteBrief, quitWhenNoted } from './start-late.ts';

/** D32: context gives up 3,000 ms after the process started, recall sooner (recall-ask.ts). */
export const CONTEXT_BUDGET_MS = 3_000;
/**
 * What a request of the brief gets, in ms, from a server that is noted to give starts no answer
 * (start-late.ts). More than `onebrain mcp` gives its own (commands/mcp.ts): no saved copy stands in for a
 * brief, so a server that is back and slow should still be heard.
 */
export const NOTED_BRIEF_MS = 700;

/**
 * The CLI's entry, which the hooks `onebrain connect` writes and the background jobs start:
 * src/index.ts where Node runs the sources, dist/index.js in the npm package, whose build turns
 * each .ts file into a .js one.
 */
export const CLI = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './index.ts' : './index.js', import.meta.url),
);

/**
 * Starts `onebrain whoami` detached to refresh the sign-in under the lock; the next prompt reads
 * it.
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

type ClientOptions = { needWorkspace?: boolean; notedMs?: number };

/**
 * Runs `work` and prints its answer, or nothing on error or timeout; always 0, nothing on stderr (a
 * slow One Brain must not block a prompt, and errors may quote the server). Never refreshes the
 * sign-in (the lock can hold 15 s, and an abort could lose a rotated token): it starts a refresher.
 * `notedMs`: gives up sooner on a server noted to not answer starts (start-late.ts).
 */
export async function failOpen(
  io: Io,
  budgetMs: number,
  work: (client: (options?: ClientOptions) => Promise<CliClient>) => Promise<string>,
): Promise<number> {
  const left = Math.max(0, budgetMs - (performance.now() - clock.startedAt));
  const controller = new AbortController();
  const bounded = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, signal: controller.signal })) as typeof fetch;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp = () => {};
  const late = new Promise<null>((resolve) => {
    giveUp = () => {
      controller.abort();
      resolve(null);
    };
    timer = setTimeout(giveUp, left);
  });
  const sooner = (ms: number) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const asked = input instanceof Request ? input.url : String(input);
      const at = performance.now();
      const heard = quitWhenNoted(io, asked, ms, giveUp);
      try {
        const response = await bounded(input, init);
        noteBrief(io, asked, performance.now() - at);
        return response;
      } finally {
        heard();
      }
    }) as typeof fetch;
  try {
    // Never a 503 busy again either, the workspace lookup included: its Retry-After does not fit
    // the budget.
    const client = ({ notedMs, ...options }: ClientOptions = {}) =>
      io.client({
        ...options,
        fetch: notedMs === undefined ? bounded : sooner(notedMs),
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
