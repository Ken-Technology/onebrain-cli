import { isFixedAddress, RANDOM_ADDRESS, shownName } from '@useonebrain/sdk';

/** An agent of the line that says who else is at work, as the server answers it under `at_work`. */
export type AtWork = { who: string };

/** How many agents the line names. The server answers no more (find.ts of the domain). */
const MOST = 10;
/** The sign behind a person's name that was cut for a list (shownName in the SDK). */
const NAME_CUT = '\u2026';
/** The last number the server gives a session's sub-agent: its count is an integer of Postgres. */
const LAST_SUB = 2_147_483_647;

/**
 * A session's address (`k7f2`), a sub-agent's (`k7f2.1`) or a fixed one (`help-bot`). The server
 * numbers sub-agents without end (`e4vv.10000`), so the number is read more widely here than by the
 * SDK's RANDOM_ADDRESS (DEV-38286).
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

/** An address, alone or with whose it is in One Brain's own labels ("m3qa.1 (your sub-agent)"). */
function isWho(who: string): boolean {
  const [, address = '', whose] = /^([^ ]+)(?: \((.+)\))?$/su.exec(who) ?? [];
  if (!isAddress(address)) return false;
  if (whose === undefined || whose === 'your sub-agent') return true;
  const [, name = ''] = /^(.+)'s agent$/su.exec(whose) ?? [];
  const whole = name.endsWith(NAME_CUT) ? name.slice(0, -NAME_CUT.length) : name;
  return whole !== '' && shownName(whole, true) === whole;
}

/**
 * The line is One Brain's own sentence in front of every session, so a server's word is not taken
 * for more than it is (DEV-38286): each agent must pass isWho, the first ten count, no task is
 * taken (it is another agent's text), and any odd answer is no agents at all.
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
 * Who else is at work, behind the address (DEV-33777). The last sentence keeps larger models from
 * asking the named agents for news they were going to send anyway. Every name goes through atWorkOf
 * again: nothing stands in this sentence that it did not let through.
 */
export function atWorkWords(answered: unknown): string {
  const agents = atWorkOf(answered);
  if (agents.length === 0) return '';
  return ` Also at work, whom your changes may touch: ${agents.map(({ who }) => who).join('; ')}. Their news comes by itself: ask only what stops you.`;
}
