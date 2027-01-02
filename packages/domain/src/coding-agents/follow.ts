import { setTimeout as sleep } from 'node:timers/promises';
import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { type AgentAccess, type AgentAnswer, callAgents } from './bridge.ts';

/** One thing a stream says. `id` is the cursor after it: with none, a reader keeps the one it has. */
export type AgentNews = { event: string; id?: string; data: unknown };
/** The chat, where to go on from, and what of it: as `events` takes them. */
export type AgentFollow = { id: string; cursor?: string; types?: string; descendants?: boolean };

/** Milliseconds between two tries while the coding agents do not answer. It doubles up to the longest. */
export const FOLLOW_WAITS = { first: 1_000, longest: 15_000 };
/** Seconds a call waits for something to happen: the most `events` takes. */
const WAIT_SECONDS = 25;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** A text that can stand on one line of a stream. Theirs is not trusted to be one. */
const isLine = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !/[\0\r\n]/.test(value);
const typeOf = (event: unknown): string => {
  const type = (event as { type?: unknown } | null)?.type;
  return isLine(type) ? type : 'message';
};

/**
 * A thread's news a page at a time, by long poll. Nothing is asked while the reader is busy, so a slow one
 * holds one page. Without a cursor the first is a snapshot.
 *
 * Throws what refuses the first call and any later refusal but two: a bad cursor is the last news, and while
 * the coding agents do not answer it says so once and tries again. `caller` is asked before each call, for
 * what the key may do now. `away` is for the first call only: a begun answer has no slot to give back.
 */
export async function* followAgents(
  ctx: Ctx,
  caller: () => Caller,
  { id, cursor, types, descendants }: AgentFollow,
  { away, waits = FOLLOW_WAITS, ...access }: AgentAccess & { waits?: typeof FOLLOW_WAITS },
): AsyncGenerator<AgentNews[], void> {
  const { left } = access;
  let at = cursor;
  let first = true;
  let pause = waits.first;
  let missing = '[]';

  const ask = (op: string, input: Record<string, unknown>) =>
    callAgents(
      ctx,
      caller(),
      op,
      { id, ...input },
      { ...access, ...(first && away ? { away } : {}) },
    );
  const placeOf = ({ cursor }: AgentAnswer): string => {
    if (isLine(cursor)) return cursor;
    log.warn('The coding agents gave no cursor');
    throw new DomainError('unavailable', 'The coding agents cannot be followed now.');
  };

  const snapshot = async (): Promise<AgentNews[]> => {
    const data = await ask('read', {});
    at = placeOf(data);
    missing = JSON.stringify(listOf(data.missing));
    return [{ event: 'snapshot', id: at, data }];
  };
  const next = async (cursor: string): Promise<AgentNews[]> => {
    const asked = performance.now();
    // The first answer comes at once: what is wrong with the request is its status.
    const wait = first ? 0 : WAIT_SECONDS;
    const got = await ask('events', {
      cursor,
      wait,
      cursors: true,
      ...(types ? { types } : {}),
      ...(descendants ? { descendants } : {}),
    });
    at = placeOf(got);
    const events = listOf(got.events);
    const cursors = listOf(got.cursors); // one for each event
    const news: AgentNews[] = events.map((data, i) => {
      const after = i === events.length - 1 ? at : cursors[i]; // the answer's own is past what it left out
      return { event: typeOf(data), ...(isLine(after) ? { id: after } : {}), data };
    });
    const away = listOf(got.missing);
    if (JSON.stringify(away) !== missing) {
      missing = JSON.stringify(away);
      news.unshift({ event: 'missing', data: { missing: away } });
    }
    // One that answers nothing at once, as while it stops, is not asked again at once.
    if (!first && news.length === 0 && performance.now() - asked < waits.first) {
      await sleep(waits.first, undefined, { signal: left });
    }
    return news;
  };

  for (;;) {
    let news: AgentNews[];
    try {
      news = await (at === undefined ? snapshot() : next(at));
      pause = waits.first;
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      const { code, message } = error;
      // An empty id clears the cursor of a reader that comes back with its last one: a browser does.
      if (code === 'stale_cursor') {
        yield [{ event: code, id: '', data: { code, message } }];
        return;
      }
      if (code !== 'unavailable' || first) throw error;
      if (pause === waits.first) yield [{ event: code, data: { code, message } }];
      await sleep(pause, undefined, { signal: left });
      pause = Math.min(2 * pause, waits.longest);
      continue;
    }
    first = false;
    yield news;
  }
}
