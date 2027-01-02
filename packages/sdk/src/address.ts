/**
 * The addresses agents message each other at (DEV-33599, DEV-34828). The server decides, and the
 * command line reads the same rule here, so it refuses a word that is no address before it sends
 * anything.
 */

/** A random address: `k7f2`, or `k7f2.1` for a sub-agent. No l, i, o, 0 or 1: people read them out. */
export const RANDOM_ADDRESS = /^[a-hjkmnp-z2-9]{4,6}(\.[1-9][0-9]{0,3})?$/;

const SHAPE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/**
 * What a fixed address does not start with: the words that mean something else where an address
 * stands, and those One Brain's own words are from (a notice is One Brain's, "your orchestrator" is a
 * sender). The server's agent_address_ok has the same list, and a test holds the two together.
 */
export const RESERVED_STARTS = ['orchestrator', 'sub-agent', 'one-brain', 'onebrain', 'system'];
/** The names that read as everybody, as the user, or as the log. */
export const RESERVED_NAMES = [
  'everyone',
  'all',
  'all-agents',
  'user',
  'your-user',
  'my-user',
  'the-user',
  'log',
];
/** `log-12`: the log, with a number. */
const LOG_NUMBER = /^log-[0-9]+$/;
/**
 * A random address with more behind it, such as `k7f2abc`: no dash, and it begins with four to six
 * characters of a random address that have a digit among them. Without the digit it is a word
 * (`backend`), which no random address is taken for.
 */
const RANDOM_START = /^(?=[a-z]{0,5}[2-9])[a-hjkmnp-z2-9]{4,6}[a-z0-9]*$/;
/** Beside "'s agent" they would read as One Brain's own words for a sender: "your orchestrator". */
const SENDER_WORDS = ['you', 'your', 'yours'];

/** The rule in words, for whoever picks a name. */
export const FIXED_ADDRESS_RULE =
  '3 to 32 lowercase letters, digits and single dashes, starting with a letter and ending with a letter or a digit, with a dash in it or more than 6 characters. It does not start with orchestrator, sub-agent, one-brain, onebrain or system, is not everyone, all-agents, my-user or the-user, nor log- and a number, has no word you, your or yours, and without a dash it does not begin like a random address with a digit in it (k7f2abc)';

/**
 * Whether a word can be the fixed address of an agent, such as `help-bot`: one its owner or an
 * admin gave it, and that stays. A dash or more than 6 characters, so none is shaped like a random
 * address. The server's agent_address_ok is the same rule, and the one that decides.
 */
export function isFixedAddress(word: string): boolean {
  return (
    SHAPE.test(word) &&
    word.length >= 3 &&
    word.length <= 32 &&
    (word.length > 6 || word.includes('-')) &&
    !RESERVED_STARTS.some((start) => word.startsWith(start)) &&
    !RESERVED_NAMES.includes(word) &&
    !LOG_NUMBER.test(word) &&
    !RANDOM_START.test(word) &&
    !word.split('-').some((part) => SENDER_WORDS.includes(part))
  );
}

/**
 * The shape of any address, random or fixed: what a route takes where an address stands. Which
 * fixed ones are refused by name (orchestrator, a word "your") only isFixedAddress says: no agent
 * has one of those.
 */
export const ANY_ADDRESS = new RegExp(
  `${RANDOM_ADDRESS.source}|^(?=.{3,32}$)(?=.{7}|[^-]*-)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`,
);
