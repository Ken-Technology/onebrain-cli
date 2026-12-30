import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Io } from './client.ts';
import { configDir, ensureConfigDir, readText } from './config.ts';
import { BY_RULE } from './hook.ts';
import { bareUrl } from './sign-in.ts';

// A server that takes a connection and never answers held every session that started on the machine for 45
// seconds: the hello and the tools for 3 each before the saved copy answered, and the resources for four
// times 10, as Claude Code asks again (DEV-35560). Its brief waited 3 seconds beside them. So
// `onebrain mcp` notes that a start got no answer in its 3 seconds, and the starts after it on this
// machine give the server a short time instead of all of it.
//
// They still ask, each time, and the first answer of the server to any `onebrain mcp` ends the note: a
// server that is back is found by the first start after that, and one that answers in the short time gives
// that start its answer as if nothing had been noted.
//
// A server that is slow is not noted: it answers most of what it is asked, and one request that takes over
// 3 seconds says little. So nothing is noted when the server was heard after that request was sent, by the
// process itself or by another: the answer that ends a note leaves its time in the file, and so does each
// answer that took longer than a noted server gets.
//
// Only `onebrain mcp` writes the note and ends it. What it asks at a start is the least the server has to
// answer: a brief that takes long says nothing about that, and one that comes does not say that `/mcp`
// answers. A slow one only leaves its time, for the hello that waits beside it.

type Where = Pick<Io, 'env' | 'home'>;

/** disconnect deletes capture-* */
const FILE = 'capture-start.late.json';
/**
 * What a request of `onebrain mcp` gets before the saved copy answers it, when its server is noted to give
 * starts no answer. It goes on for the rest of its time with nobody waiting: its answer ends the note. A
 * server that is well answers in half of this, a new connection and its TLS included.
 */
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

/**
 * Notes that the server at `url` gave a start no answer to what it asked `ms` ago. Not when another
 * process heard it since: one that is slow answers most of what it is asked, and what was asked while it
 * hung runs out of time after it is back.
 */
export function noteNoAnswer(where: Where, url: string, ms: number): void {
  if (waitsAlways(where)) return;
  const server = bareUrl(new URL(url).href);
  const mark = markOf(where, `${server}/`);
  if (!mark?.heard || mark.at < Date.now() - ms) write(where, server, false);
}

/**
 * The server that `asked` went to answered after `ms`, whatever it said: it is not noted any more. One that
 * is slower than a noted server may be leaves word of it, noted or not, for the start that waits beside
 * this one. A faster one needs none: a note would take nothing from its starts.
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
