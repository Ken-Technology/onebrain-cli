import { type CliClient, unwrap } from '../client.ts';
import { oneLine } from '../hook.ts';
import { cleaned, named, printed, typed } from './clean.ts';

/**
 * `12-25 13:41Z`, in UTC as `onebrain message log` prints its times, and the room it takes in front
 * of a second line. It was this machine's clock with no word on which: a person who read both lists
 * took the two for one clock, and on a server set to another zone they were hours apart.
 */
const when = (iso: string) => {
  const at = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())} ${two(at.getUTCHours())}:${two(at.getUTCMinutes())}Z  `;
};
const INDENT = ' '.repeat('12-25 13:41Z  '.length);

/** What a piece says beyond `said`, which stands in front of it: a piece of a title says nothing more. */
function beyond(said: string, piece: string): string {
  const text = oneLine(piece);
  if (said.startsWith(text.replace(/\.{3}$/, ''))) return '';
  return text.startsWith(said) ? text.slice(said.length).trim() : text;
}

/**
 * What `onebrain message log --search` prints: the talks, jobs and routine notes with these words, a
 * line each. `json`: the server's answer instead, cleaned as the log's is (clean.ts).
 */
export async function printSearch(client: CliClient, words: string, json = false): Promise<string> {
  const { api, workspace } = client;
  const answer = unwrap(
    await api.POST('/v1/workspaces/{workspace}/agent-board/search', {
      params: { path: { workspace } },
      body: { q: words },
    }),
  );
  if (json) return `${JSON.stringify(cleaned(answer), null, 2)}\n`;
  const { found, agents, people, jobs } = answer;
  const job = new Map(jobs.map((one) => [one.id, one]));
  const agent = new Map(agents.map((one) => [one.id, one.name]));
  const person = new Map(people.map((one) => [one.id, named(one.name)]));
  const line = (...parts: string[]) => oneLine(parts.filter(Boolean).join(': '));
  const below = (piece: string) => (piece ? `\n${INDENT}${piece}` : '');

  const groups: [heading: string, lines: string[]][] = [
    [
      'Talks',
      found.talks.data.map(({ talk, at, piece, notice }) => {
        const title = oneLine(talk.title ?? '');
        const between = talk.jobs.flatMap((id) => job.get(id)?.label ?? []).join(', ');
        const head = `${when(at)}${line(between, title)}`;
        const more = below(beyond(title, piece.text));
        return notice ? printed(typed(head) + more) : printed(typed(head + more));
      }),
    ],
    [
      'Jobs',
      found.jobs.data.flatMap(({ job: id, at, piece }) => {
        const one = job.get(id);
        if (!one) return [];
        const title = oneLine(one.title ?? '');
        const more = beyond(oneLine(`${one.label} ${title}`), piece.text);
        return printed(typed(`${when(at)}${line(one.label, title)}${below(more)}`));
      }),
    ],
    [
      'Routine notes',
      found.notes.data.map(({ note, piece }) => {
        const from = agent.get(note.from ?? '') ?? person.get(note.person ?? '') ?? 'One Brain';
        const to = note.to.flatMap((id) => agent.get(id) ?? []).join(', ');
        const who = `${when(note.at)}${line(to ? `${from} to ${to}` : from)}`;
        const said = `: ${oneLine(piece.text)}`;
        return note.kind === 'notice' ? printed(typed(who) + said) : printed(typed(who + said));
      }),
    ],
  ];
  const lines = groups.flatMap(([heading, of]) => (of.length > 0 ? [heading, ...of] : []));
  if (lines.length === 0) return `Nothing found for "${oneLine(words)}".\n`;
  const { talks, jobs: work, notes } = found;
  if (talks.more || work.more || notes.more) lines.push('More was found. Add a word.');
  return `${lines.join('\n')}\n`;
}
