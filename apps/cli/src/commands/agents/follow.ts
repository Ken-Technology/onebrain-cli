import { ApiError, type Io, noAnswer } from '../../client.ts';
import { type Ask, patience, pause, within } from './call.ts';
import { listOf } from './command.ts';
import { asked } from './events.ts';
import { cell, clean, command, lines, type Obj, objs, str } from './print.ts';
import { streams } from './stream.ts';

/** The longest the server holds one question: it takes 25 seconds for events and 45 for an end. */
const HELD = { events: 25, wait: 45 };
/** What an answer may take on its way, past the time the server was asked to hold the question. */
const ON_ITS_WAY_MS = 5000;

/**
 * What happens in a thread from a cursor on, one answer after the other, until its chat has ended. The
 * one place that asks for it. What is there already is asked for, and what happens next comes over a
 * stream (AMEM-165), which starts where the last answer ended. When a stream breaks off, the next question
 * finds out why, and waits for a server that is gone. A server without streams is only asked.
 *
 * A cursor the server no longer takes is replaced by a snapshot, which is handed on as an answer too.
 * `left` ends it, and a question that is under way when it aborts throws.
 */
export async function* happening(
  io: Io,
  ask: Ask,
  from: Obj,
  reached = false,
  left?: AbortSignal,
): AsyncGenerator<Obj, void> {
  const patient = patience(io, reached, undefined, undefined, left);
  let { cursor, since, ...rest } = from;
  const open = streams(io);
  let hasStreams = true;
  let wait = 0; // seconds the next question is held: not before a stream
  let ended = false; // as the last answer had it. Whether that was all is not worth a wait
  while (!left?.aborted) {
    let answer: Obj;
    const began = performance.now();
    try {
      const body = {
        ...rest,
        ...(cursor ? { cursor } : since === undefined ? {} : { since }),
        wait: ended ? 0 : wait,
      };
      answer = await patient(() => ask('events', body));
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'stale_cursor')) throw error;
      io.stderr(
        'The cursor is no longer good, so here is a snapshot of the thread. Some of it may be known, and something before it may be missing.\n',
      );
      const { id, types } = from;
      answer = await patient(() => ask('read', { id }));
      cursor = str(answer.cursor);
      // A snapshot has every type: only `events` can be asked for some.
      const some = types === undefined ? null : listOf(str(types));
      const messages = objs(answer.messages).filter(
        ({ type }) => some?.includes(str(type)) ?? true,
      );
      yield { ...answer, messages };
      continue;
    }
    cursor = str(answer.cursor) || cursor;
    ended = answer.state === 'ended';
    if (objs(answer.events).length > 0) {
      yield answer;
      continue;
    }
    if (ended) return;
    if (hasStreams && cursor) {
      const news = streaming(io, open, { ...rest, cursor }, left);
      try {
        let next = await news.next();
        for (; !next.done; next = await news.next()) {
          cursor = str(next.value.cursor) || cursor;
          if (next.value.missing || objs(next.value.events).length > 0) yield next.value;
        }
        hasStreams = next.value !== 'none';
        wait = next.value === 'over' ? 0 : HELD.events;
      } finally {
        await news.return('over'); // whoever reads this may have had enough
      }
    }
    // Neither a server that does not hold the question nor a stream that ends at once is asked in a circle.
    if (performance.now() - began < 1000) await pause(1000, left);
  }
}

/**
 * What a stream brings, each event as an answer of `events`, until it ends. `over`: it was there, and
 * the next question is one for what came since. `lost`: it could not be opened now. `none`: there is none.
 */
async function* streaming(
  io: Io,
  open: ReturnType<typeof streams>,
  about: Obj,
  left?: AbortSignal,
): AsyncGenerator<Obj, 'over' | 'lost' | 'none'> {
  // The end of the chat is a status, so that is asked for too, and kept back from who did not ask for it.
  const asked = about.types ? listOf(str(about.types)) : null;
  const extra = asked !== null && !asked.includes('status');
  const types = extra ? [...asked, 'status'].join(',') : about.types;
  let stream: Awaited<ReturnType<typeof open>>;
  try {
    stream = await open({ ...about, types }, left);
  } catch (error) {
    if (left?.aborted) return 'over';
    // What refuses it refuses the next question too, and says so there.
    if (!(error instanceof ApiError) && noAnswer(error) === null) throw error;
    return 'lost';
  }
  if (!stream) return 'none';
  for await (const { event, id, data } of stream) {
    if (event === 'stale_cursor') break; // the next question says so
    if (event === 'unavailable') {
      io.stderr(clean(`${str(data.message)} Waiting until they do.\n`));
    } else if (event === 'missing') yield { v: 1, ...data };
    else {
      const hidden = extra && event === 'status';
      yield { v: 1, events: hidden ? [] : [data], cursor: id };
      const whose = str(data.chat_id) || about.id;
      if (event === 'status' && data.state === 'ended' && whose === about.id) break;
    }
  }
  return 'over';
}

/** Asks until the chat, or its children, are done or need somebody, or `timeout` seconds are over. */
export async function waiting(
  io: Io,
  ask: Ask,
  about: Obj,
  timeout = Number.POSITIVE_INFINITY,
  reached = false,
): Promise<Obj> {
  const end = performance.now() + timeout * 1000;
  const patient = patience(io, reached, end, `No end in ${timeout} seconds`);
  const left = () => Math.max(0, end - performance.now());
  for (;;) {
    const began = performance.now();
    const answer = await patient(() =>
      within(left() + ON_ITS_WAY_MS, (signal) => {
        const held = Math.min(HELD.wait, Math.ceil(left() / 1000));
        return ask('wait', { ...about, timeout: held }, signal);
      }),
    );
    if (answer.done !== false || performance.now() >= end) return answer;
    if (performance.now() - began < 1000) await pause(Math.min(1000, left()));
  }
}

/**
 * Says how a wait ended, as `ob-agent run` does: the last text on stdout, all else on stderr. 0: every
 * turn is done. 1: one is not. 2: one waits for an answer, and here is what it asks and how to answer.
 */
export function endOf(io: Io, answer: Obj, timeout: number | undefined, quiet: boolean): number {
  const chats = objs(answer.chats);
  if (answer.done === false) {
    const now = chats.map(({ id, state }) => ` ${cell(id)} is ${cell(state)}.`).join('');
    io.stderr(clean(`There was nothing in ${timeout} seconds.${now}\n`));
    return 1;
  }
  let code = chats.length > 0 ? 0 : 1;
  if (chats.length === 0) io.stderr('The answer names no chat.\n');
  for (const { id, state, reason, text, requests } of chats) {
    const chat = str(id);
    const open = objs(requests);
    const waits = open.length > 0 || str(state).startsWith('waiting_');
    if (waits) code = 2;
    else if (reason !== 'done') code = Math.max(code, 1);
    const said = lines(clean(str(text)));
    if (said && !waits && !quiet)
      io.stdout(chats.length > 1 ? `${clean(cell(id))}:\n${said}` : said);
    if (waits && open.length === 0) {
      const look = command(io, 'screen', chat);
      const press = command(io, 'keys', chat, '1', 'Enter');
      io.stderr(
        clean(`${chat} is ${cell(state)}. See it: ${look}\nPress keys, such as: ${press}\n`),
      );
    }
    for (const request of open) io.stderr(clean(asked(io, chat, request)));
    if (waits || reason === 'done') continue;
    io.stderr(
      clean(
        reason
          ? `${chat}: its turn ended as ${cell(reason)}\n`
          : `${chat} is ${cell(state)} with no answer\n`,
      ),
    );
  }
  return code;
}
