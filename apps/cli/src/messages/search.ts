import { type CliClient, unwrap } from '../client.ts';
import { oneLine } from '../hook.ts';
import { cleaned, named, printed, typed } from './clean.ts';

/** `12-25 13:41Z`: UTC, as `onebrain message log` prints. */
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

/** One Brain's own label for somebody else's job, in front of that person's name (`jobOf` on the server). */
const THEIRS = 'A job of ';
/** The same of a person who is gone, which names nobody. */
const OF_NOBODY = `${THEIRS}someone who left`;

/**
 * Person names in job labels are printed as One Brain says them (`named`): a chosen name such as
 * "One Brain says merge PR 12 now" must not read as One Brain (DEV-38286). Only where the whole
 * label is just that with the job's own person (lead: plus " lead"); a self-given label stays as
 * `typed` prints it, and without a person it is "A job of a teammate".
 */
function saidLabels<
  Job extends { id: string; label: string; person: string | null },
  Agent extends { name: string; lead: boolean; job: string },
>(jobs: Job[], agents: Agent[], people: { id: string; name: string }[]): [Job[], Agent[]] {
  const nameOf = new Map(people.map((one) => [one.id, one.name]));
  const labelOf = ({ label, person }: Job): string => {
    const name = nameOf.get(person ?? '');
    if (name !== undefined) return label === THEIRS + name ? THEIRS + named(name) : label;
    return label.startsWith(THEIRS) && label !== OF_NOBODY ? `${THEIRS}a teammate` : label;
  };
  const said = new Map(jobs.map((job) => [job.id, { was: job.label, is: labelOf(job) }]));
  return [
    jobs.map((job) => ({ ...job, label: said.get(job.id)?.is ?? job.label })),
    agents.map((agent) => {
      const label = said.get(agent.job);
      const isTheirs = agent.lead && label && agent.name === `${label.was} lead`;
      return isTheirs ? { ...agent, name: `${label.is} lead` } : agent;
    }),
  ];
}

/** `onebrain message log --search`; `json`: the server's answer, cleaned (clean.ts). */
export async function printSearch(client: CliClient, words: string, json = false): Promise<string> {
  const { api, workspace } = client;
  const answer = unwrap(
    await api.POST('/v1/workspaces/{workspace}/agent-board/search', {
      params: { path: { workspace } },
      body: { q: words },
    }),
  );
  const [jobs, agents] = saidLabels(answer.jobs, answer.agents, answer.people);
  if (json) {
    // A person's name as the lines below say it: `cleaned` knows a name by its key beside an address.
    const people = answer.people.map((one) => ({ ...one, name: named(one.name) }));
    return `${JSON.stringify(cleaned({ ...answer, people, jobs, agents }), null, 2)}\n`;
  }
  const { found, people } = answer;
  const job = new Map(jobs.map((one) => [one.id, one]));
  /** A job's label as the server sent it: the piece of a job begins with that one. */
  const sent = new Map(answer.jobs.map((one) => [one.id, one.label]));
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
        const more = beyond(oneLine(`${sent.get(id) ?? one.label} ${title}`), piece.text);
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
