import { type Caller, literal, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../types.ts';
import { boardCaller } from './board-caller.ts';
import { showBoard } from './board-rows.ts';
import type { BoardFound, BoardPiece, BoardSearch } from './board-types.ts';
import { requireMessages, requireMessagesIn } from './settings.ts';
import { exact, HUMP, isWord, namesIn, pairsOf, plain } from './stems.ts';

const MOST_WORDS = 10;

/**
 * `q` as agent_message_query (422-agent-message-search.sql) takes it: whole words, names as indexed, and the
 * start still being typed. `typed` is each name as written.
 */
export function searchWords(q: string): {
  words: string[];
  names: string[];
  last: string;
  typed: string[];
} {
  const text = plain(q);
  const all = namesIn(text);
  const end = all.at(-1);
  // Behind a space it is whole. So is the tenth when there are more, which do not count.
  const open = end && all.length <= MOST_WORDS && !/\s/.test(text.slice(end.at + end.name.length));
  const found = { words: [], names: [], last: '', typed: [] } as ReturnType<typeof searchWords>;
  for (const one of all.slice(0, MOST_WORDS)) {
    const { name, pieces } = one;
    const parts = pieces.length > 1 ? pairsOf(pieces) : [exact(name)];
    if (open && one === end) found.last = parts.pop() as string;
    if (pieces.length === 1 && isWord(name)) {
      found.words.push(...parts);
    } else {
      found.names.push(...parts);
      found.typed.push(name.toLowerCase());
    }
  }
  return found;
}

const PIECE_MAX = 160;
const CUT = '...';
/** Where a word can start: a run of letters and digits, and a part of a name in one. */
const STARTS = new RegExp(`(?<![\\p{L}\\p{N}])(?=[\\p{L}\\p{N}])|${HUMP.source}`, 'gu');
/** A text as words are looked for in it, in lower case and without accents, and where each place of it is in that, if not there. */
function bare(text: string): { low: string; at?: number[] } {
  // Most texts: every letter stays where it is.
  if (/^[\0-\x7f]*$/.test(text)) return { low: text.toLowerCase() };
  let low = '';
  const at: number[] = [];
  for (const letter of text) {
    for (let unit = 0; unit < letter.length; unit++) at.push(low.length);
    low += (letter < '\u0080' ? letter : plain(letter)).toLowerCase();
  }
  at.push(low.length);
  return { low, at };
}

/** The piece of a text around the first word that starts with one of `words`, with each such word in it marked. */
export function pieceOf(text: string, words: string[]): BoardPiece {
  const line = text.replace(/\s+/g, ' ').trim();
  const { low, at } = bare(line);
  const inLow = (place: number) => (at ? (at[place] as number) : place);
  const wanted = words.map((word) => plain(word).toLowerCase()).filter(Boolean);
  const marks: BoardPiece['marks'] = [];
  for (const { index } of line.matchAll(STARTS)) {
    if (index < (marks.at(-1)?.[1] ?? 0)) continue;
    const start = inLow(index);
    const fits = wanted.filter((word) => low.startsWith(word, start));
    if (fits.length === 0) continue;
    const until = start + Math.max(...fits.map((word) => word.length));
    let end = index;
    while (inLow(end) < until) end += 1;
    const rest = /^[\p{L}\p{N}\p{M}]*/u.exec(line.slice(end))?.[0] ?? '';
    marks.push([index, end + rest.length]);
  }
  if (line.length <= PIECE_MAX) return { text: line, marks };

  const room = PIECE_MAX - 2 * CUT.length;
  const [from, to] = marks[0] ?? [0, 0];
  const before = Math.floor(Math.max(0, room - (to - from)) / 2);
  let start = Math.max(0, Math.min(from - before, line.length - room));
  let end = Math.min(line.length, start + room);
  // At spaces, or without one where it falls, but not inside of a character of two units.
  if (start > 0) {
    const space = line.indexOf(' ', start - 1);
    if (space >= 0 && space < from) start = space + 1;
    else if (/[\udc00-\udfff]/.test(line[start] as string)) start += 1;
  }
  if (end < line.length) {
    const space = line.lastIndexOf(' ', end);
    if (space > start && space >= to) end = space;
    else if (/[\ud800-\udbff]/.test(line[end - 1] as string)) end -= 1;
  }
  const lead = start > 0 ? CUT : '';
  const shift = lead.length - start;
  return {
    text: `${lead}${line.slice(start, end)}${end < line.length ? CUT : ''}`,
    marks: marks
      .filter(([at]) => at < end)
      .map(([at, until]) => [at + shift, Math.min(until, end) + shift]),
  };
}

type Hit = {
  finds: 'talk' | 'job' | 'note';
  /** The talk, job or note. */
  id: string;
  /** Its newest message with the words, or its own id for a hit in its summary. And when that was written. */
  hit: string;
  at: string | Date;
  /** What to mark of the words: no "the" and no "is". */
  marks: string[];
};

const texts = (words: string[]) =>
  sql`array[${sql.join(
    words.map((word) => sql`${literal(word)}`),
    sql`, `,
  )}]::text[]`;
const pick = <T>(all: Map<string, T>, ids: (string | null | undefined)[]): T[] =>
  [...new Set(ids)].flatMap((id) => all.get(id ?? '') ?? []);

/** POST agent-board/search: talks, jobs and notes with these words, at most `limit` of each. */
export async function searchMessages(
  ctx: Ctx,
  caller: Caller,
  { q, limit }: { q: string; limit: number },
): Promise<BoardSearch> {
  boardCaller(caller);
  const { words, names, last, typed } = searchWords(q);
  if (words.length + names.length === 0 && last === '') {
    await requireMessages(ctx, caller);
    const none = { data: [], more: false };
    return { found: { talks: none, jobs: none, notes: none }, agents: [], people: [], jobs: [] };
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    const group = (finds: Hit['finds']) => sql`
      select ${sql.raw(`'${finds}'`)} as finds, h.found_id as id, h.hit_id as hit, h.at, q.marks
        from q, agent_words_matching(${sql.raw(`'${finds}'`)}, q.whole, q.start, ${limit + 1}) h`;
    // Sent together. With messages off the first refuses, whatever the second finds.
    const [, hits] = await Promise.all([
      requireMessagesIn(tx, caller),
      tx.execute<Hit>(sql`
        with q as (select * from agent_message_query(${texts(words)}, ${texts(names)}, ${literal(last)}))
        ${group('talk')} union all ${group('job')} union all ${group('note')}`),
    ]);

    // Read as the caller: what they may not read does not come back, and is no hit.
    const of = (finds: Hit['finds']) => hits.filter((hit) => hit.finds === finds);
    const shown = await showBoard(tx, ctx, caller, {
      talks: of('talk').map((hit) => hit.id),
      jobs: of('job').map((hit) => hit.id),
      messages: hits.filter((hit) => hit.finds === 'note' || hit.hit !== hit.id).map((h) => h.hit),
    });
    const marked = [...typed, ...(hits[0]?.marks ?? [])];
    const piece = (...parts: (string | null | undefined)[]) =>
      pieceOf(parts.filter(Boolean).join(' '), marked);
    // One more than `limit` was asked for: it says that there are more.
    const found = <T>(finds: Hit['finds'], show: (hit: Hit) => T | null): BoardFound<T> => {
      const data = of(finds).flatMap((hit) => show(hit) ?? []);
      return { data: data.slice(0, limit), more: data.length > limit };
    };
    const written = ({ at }: Hit) => new Date(at).toISOString();
    const talks = found('talk', (one) => {
      const { id, hit } = one;
      const talk = shown.talks.get(id);
      const message = shown.messages.get(hit);
      if (!talk || (hit !== id && !message)) return null;
      const text = message ? piece(message.text) : piece(talk.title, talk.detail);
      const notice = message?.kind === 'notice' && { notice: true as const };
      return { talk, at: written(one), piece: text, ...notice };
    });
    const jobs = found('job', (one) => {
      const { id } = one;
      const job = shown.jobs.get(id);
      if (!job) return null;
      const summary = shown.summaries.get(id)?.parts.map((part) => part.text) ?? [];
      return {
        job: id,
        notes: shown.counts.get(id)?.notes ?? 0,
        at: written(one),
        piece: piece(job.label, job.title, job.now, summary.join('')),
      };
    });
    const notes = found('note', ({ id }) => {
      const note = shown.messages.get(id);
      const [agent] = note ? pick(shown.agents, [note.from, ...note.to]) : [];
      return note && agent ? { note, job: agent.job, piece: piece(note.text) } : null;
    });

    // Who and what these hits name, and nothing of the one that only says there are more.
    const agents = pick(
      shown.agents,
      notes.data.flatMap(({ note }) => [note.from, ...note.to]),
    );
    const named = pick(shown.jobs, [
      ...talks.data.flatMap(({ talk }) => talk.jobs),
      ...jobs.data.map(({ job }) => job),
      ...notes.data.map(({ job }) => job),
      ...agents.map(({ job }) => job),
    ]);
    const people = pick(shown.people, [
      ...named.map(({ person }) => person),
      ...talks.data.map(({ talk }) => talk.ask?.person),
      ...notes.data.map(({ note }) => note.person),
    ]);
    return { found: { talks, jobs, notes }, agents, people, jobs: named };
  });
}
