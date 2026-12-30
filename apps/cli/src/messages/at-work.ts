import { isFixedAddress, RANDOM_ADDRESS, shownName } from '@useonebrain/sdk';

/**
 * One agent of the line that says who else is at work, as the server answers it under `at_work`
 * (AtWork in words.ts of the domain): One Brain's own word for it, its address and whose it is.
 */
export type AtWork = { who: string };

/** How many agents the line names. The server answers no more (find.ts of the domain). */
const MOST = 10;
/** The sign behind a person's name that was cut for a list (shownName in the SDK). */
const NAME_CUT = '\u2026';
/** The last number the server gives a session's sub-agent: its count is an integer of Postgres. */
const LAST_SUB = 2_147_483_647;

/**
 * Whether a word is an address as the server gives one out: a session's (`k7f2`), a sub-agent's
 * (`k7f2.1`) or a fixed one (`grok-bot`). The server numbers a session's sub-agents one after the
 * other with no end before its column's (nextNumber in sessions.ts of the domain), so `e4vv.10000`
 * is an address of its own making, and it names that agent in this line. RANDOM_ADDRESS of the SDK
 * takes four digits: with it the line was gone for that session and for its sub-agents
 * (DEV-38286). So the number is read here, and here alone: what else reads an address, the
 * server's routes and `onebrain message` among them, takes what it took.
 */
function isAddress(word: string): boolean {
  const [session = '', sub, ...more] = word.split('.');
  if (sub === undefined) return RANDOM_ADDRESS.test(session) || isFixedAddress(session);
  return (
    more.length === 0 &&
    RANDOM_ADDRESS.test(session) &&
    /^[1-9][0-9]{0,9}$/.test(sub) &&
    Number(sub) <= LAST_SUB
  );
}

/**
 * Whether a server's word for an agent is one that One Brain writes: an address, alone or with
 * whose it is behind it, in One Brain's own labels. "m3qa", "m3qa.1 (your sub-agent)", "grok-bot
 * (Bob Stone's agent)", "t9gw (a teammate's agent)". A name there is one that One Brain says, as
 * its server cuts it: said again, it is the same (shownName).
 */
function isWho(who: string): boolean {
  const [, address = '', whose] = /^([^ ]+)(?: \((.+)\))?$/su.exec(who) ?? [];
  if (!isAddress(address)) return false;
  if (whose === undefined || whose === 'your sub-agent') return true;
  const [, name = ''] = /^(.+)'s agent$/su.exec(whose) ?? [];
  const whole = name.endsWith(NAME_CUT) ? name.slice(0, -NAME_CUT.length) : name;
  return whole !== '' && shownName(whole, true) === whole;
}

/**
 * What of a server's answer is that line's agents (DEV-38286). A server's word is not taken for
 * more than it is, and the line is One Brain's own sentence in front of every session: whoever
 * answers at the server's address wrote it. The hooks showed any `who` and `task` as sent: a
 * sentence as `who` went on in One Brain's name, a `task` with a line end and a tag of ours stood
 * whole, and 500 agents made a line of a million characters. So an answer counts only where each
 * agent is an address with at most one of our labels (isWho), and of those the first ten. No task
 * is taken: a task is what another agent typed, and no server names one since 0.3.4 (atWorkNamed
 * in words.ts of the domain). Any other answer is no agents at all, and so no line: one agent that
 * is not as One Brain writes it says that this is not its answer.
 */
export function atWorkOf(answered: unknown): AtWork[] {
  if (!Array.isArray(answered)) return [];
  const agents: AtWork[] = [];
  for (const one of answered) {
    const who = (one as { who?: unknown } | null)?.who;
    if (typeof who !== 'string' || !isWho(who)) return [];
    if (agents.length < MOST) agents.push({ who });
  }
  return agents;
}

/**
 * Who else is at work, behind the address (DEV-33777). With 13 wordings that did not name them,
 * Haiku told an agent what it had to know in 42 to 72% of the runs where one had to, and those that
 * made it tell more also made it write where nobody had to know. With this line it was 67 to 72%,
 * and it kept silent as before.
 * The last sentence is for Sonnet and Opus: with a name before them they asked it for news it was
 * going to send anyway (36 of 56 runs of such a job, with the sentence none of 12).
 *
 * Each agent is what atWorkOf takes, asked here once more: nothing stands in this sentence that it
 * did not let through, whoever calls. Our sentence stands after all agents, and nothing of ours
 * between two but the sign that parts them.
 */
export function atWorkWords(answered: unknown): string {
  const agents = atWorkOf(answered);
  if (agents.length === 0) return '';
  return ` Also at work, whom your changes may touch: ${agents.map(({ who }) => who).join('; ')}. Their news comes by itself: ask only what stops you.`;
}
