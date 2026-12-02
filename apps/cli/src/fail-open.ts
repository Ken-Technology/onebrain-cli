import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { type CliClient, type Io, RenewalNeeded } from './client.ts';

/** D32: context gives up 3,000 ms after the process started, recall 1,500 ms. */
export const CONTEXT_BUDGET_MS = 3_000;
export const RECALL_BUDGET_MS = 1_500;
const FLOOR_DEFAULT = 0.6;

/** Where the budget starts: 0 is the process start, which performance.now() counts from. Tests move it. */
export const clock = { startedAt: 0 };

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
  work: (client: () => Promise<CliClient>) => Promise<string>,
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
    const client = () =>
      io.client({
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

/** The prompt and the working folder out of a hook's stdin JSON. Every client sends `prompt` and `cwd`. */
export function hookInput(raw: string | null): { prompt: string | null; cwd: string | null } {
  try {
    const data = JSON.parse(raw ?? '') as Record<string, unknown> | null;
    return {
      prompt: typeof data?.prompt === 'string' ? data.prompt : null,
      cwd: typeof data?.cwd === 'string' && data.cwd !== '' ? data.cwd : null,
    };
  } catch {
    return { prompt: null, cwd: null };
  }
}

/**
 * What a hook prints, by client (the vendors' hook docs, read 23 Nov 2026): Claude Code and Codex
 * add plain stdout to the context; Cursor's sessionStart reads { additional_context } and its
 * prompt hook cannot add context; Gemini CLI reads hookSpecificOutput.additionalContext and wants
 * JSON alone on stdout. No --hook prints plain text. Another client name prints nothing.
 */
export function hookOutput(
  client: string | undefined,
  event: 'start' | 'prompt',
  text: string,
): string {
  if (text.trim() === '') return '';
  if (client === undefined || client === 'claude-code' || client === 'codex') {
    return text.endsWith('\n') ? text : `${text}\n`;
  }
  if (client === 'cursor') {
    return event === 'start' ? `${JSON.stringify({ additional_context: text })}\n` : '';
  }
  if (client === 'gemini') {
    const hookEventName = event === 'start' ? 'SessionStart' : 'BeforeAgent';
    return `${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } })}\n`;
  }
  return '';
}

/** The recall floor: RECALL_MIN_CONFIDENCE when it is a number from 0 to 1, else 0.6 (D5). */
export function recallFloor(env: Record<string, string | undefined>): number {
  const raw = env.RECALL_MIN_CONFIDENCE?.trim();
  const value = raw ? Number(raw) : Number.NaN;
  return value >= 0 && value <= 1 ? value : FLOOR_DEFAULT;
}

/** One Brain paths from --scope flags: slashes and spaces trimmed, empty ones dropped. */
export function scopeFlags(values: string[] | undefined): string[] {
  return (values ?? []).map((path) => path.replace(/^[\s/]+|[\s/]+$/g, '')).filter(Boolean);
}
