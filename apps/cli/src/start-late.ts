import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Io } from './client.ts';
import { configDir, ensureConfigDir, readText } from './config.ts';
import { BY_RULE } from './hook.ts';
import { bareUrl } from './sign-in.ts';

// A server that never answers held every session start 45 s (DEV-35560). So `onebrain mcp` notes a
// start that got no answer in 3 s, and later starts give a shorter time. They still ask, and the
// first answer ends the note. Slow is not noted: nothing is noted if the server was heard since the
// request was sent. Only `onebrain mcp`
// writes and ends it: what it asks at a start is the least a server has to answer.

type Where = Pick<Io, 'env' | 'home'>;

/** disconnect deletes capture-* */
const FILE = 'capture-start.late.json';
/** Time before the saved copy answers on a noted server; the request goes on and ends the note. */
export const NOTED_LIMIT_MS = 300;
/** How long the note counts, in ms. Each start that gets no answer writes it anew. */
export const LATE_COUNTS_MS = 2 * 60_000;
/** How often a request that had its short time looks for the note: another start may write it, or take it away. */
const LOOK_MS = 100;

/** `ONEBRAIN_START_WAIT=always`, or any value it does not know: every start waits, and nothing is noted. */
export const waitsAlways = ({ env }: Where): boolean =>
  !BY_RULE.includes((env.ONEBRAIN_START_WAIT ?? '').trim().toLowerCase());

/** What is written there: when the server at `server` gave a start no answer or, after that, when it was heard. */
type Mark = { server: string; at: number; heard?: boolean };

/** What is written of the server that `asked` goes to, while it counts. */
function markOf({ home }: Where, asked: string): Mark | null {
  try {
    const mark = JSON.parse(readText(join(configDir(home), FILE), undefined, 4_000));
    // After now too, by as much at most: the clock may have been set.
    const counts = Math.abs(Date.now() - mark.at) < LATE_COUNTS_MS;
    return counts && new URL(asked).href.startsWith(`${mark.server}/`) ? mark : null;
  } catch {
    return null;
  }
}

const isNoted = (where: Where, asked: string): boolean => {
  const mark = markOf(where, asked);
  return mark !== null && !mark.heard;
};

/** Not with writePrivate: that starts a program on Windows, for each slow answer, and there is no secret in this. */
function write({ home }: Where, server: string, heard: boolean): void {
  const file = join(configDir(home), FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    ensureConfigDir(home);
    writeFileSync(temporary, JSON.stringify({ server, at: Date.now(), heard }), { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // A full disk still ends a note. Where nothing can be written or removed, it counts for its two minutes.
    for (const each of heard ? [temporary, file] : [temporary]) {
      try {
        rmSync(each, { force: true });
      } catch {} // a folder in its place
    }
  }
}

/** Notes that a start got no answer, unless another process heard the server since. */
export function noteNoAnswer(where: Where, url: string, ms: number): void {
  if (waitsAlways(where)) return;
  const server = bareUrl(new URL(url).href);
  const mark = markOf(where, `${server}/`);
  if (!mark?.heard || mark.at < Date.now() - ms) write(where, server, false);
}

/**
 * The server answered: the note ends. A slow answer leaves its time for a start waiting beside it.
 */
export function noteAnswer(where: Where, asked: string, ms: number): void {
  if (waitsAlways(where)) return;
  const slow = ms > NOTED_LIMIT_MS;
  // Nearly always there is no file.
  if (!slow && !existsSync(join(configDir(where.home), FILE))) return;
  if (slow || isNoted(where, asked)) write(where, new URL(asked).origin, true);
}

/** The same for a brief: it leaves word when it is slow, and ends no note. */
export function noteBrief(where: Where, asked: string, ms: number): void {
  if (ms > NOTED_LIMIT_MS && !isNoted(where, asked)) noteAnswer(where, asked, ms);
}

/**
 * Calls `quit` once a request to `asked` has waited `ms` and its server is noted. Answers what ends the
 * look: the request has its answer, or nobody waits for it any more.
 */
export function quitWhenNoted(
  where: Where,
  asked: string,
  ms: number,
  quit: () => void,
): () => void {
  if (waitsAlways(where)) return () => {};
  let timer: ReturnType<typeof setTimeout>;
  let over = false;
  const look = () => {
    if (over) return;
    if (isNoted(where, asked)) quit();
    else wait(LOOK_MS);
  };
  const wait = (left: number) => {
    // What had arrived by then is read first.
    timer = setTimeout(() => setImmediate(look), left);
  };
  wait(ms);
  return () => {
    over = true;
    clearTimeout(timer);
  };
}
