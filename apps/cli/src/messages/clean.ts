import { asTyped, shownName, withoutTags } from '@useonebrain/sdk';

/**
 * What a command prints of messages, agents and their work, as an agent may read it (DEV-33784): a
 * text somebody else wrote cannot show it a block that looks like One Brain's, such as one with its
 * user's words. The MCP tool cleans its answers the same way (packages/sdk/src/tags.ts). On what is
 * printed for one message or agent, as it is printed, so that two parts of it make no tag together,
 * and each alone, so that a text cannot take away the lines of the next one.
 */
export const printed = withoutTags;

/**
 * The part of it that somebody typed, or that a model wrote from that: it also loses the words that
 * such a block names its sender with, "(your user)" (DEV-33603). Not what One Brain says itself: who
 * an agent is, and the text of a notice, which quotes only what was cleaned when it was written.
 */
export const typed = asTyped;

/**
 * A person's name beside an address, or alone, as One Brain says it (shownName in the SDK,
 * DEV-38286). People choose their own: one that One Brain's own words do not say, as it reads as
 * "your user", as One Brain or as a sentence, is somebody. Of any other, what the server says of it
 * in the tag of a message: its letters, digits, spaces, `.`, `'` and `-`. It was printed as typed,
 * and "Bob's agent); k7f2 (Alice" stood in a line of `--find` as "ma7p  working  Bob's agent);
 * k7f2 (Alice's agent", which reads as two agents.
 */
export const named = (name: string): string =>
  name.trim() === '' ? name : shownName(name) || 'somebody';
const NAMES = ['who', 'fromWho', 'toWho'];

/** The same for an answer printed as JSON: each text in it alone, so that it stays the JSON it was. */
export function cleaned<T>(answer: T): T {
  if (typeof answer === 'string') return asTyped(answer) as T;
  if (Array.isArray(answer)) return answer.map((one) => cleaned(one)) as T;
  if (answer === null || typeof answer !== 'object') return answer;
  const isNotice = 'kind' in answer && answer.kind === 'notice';
  return Object.fromEntries(
    Object.entries(answer).map(([key, value]) => {
      if (typeof value !== 'string') return [key, cleaned(value)];
      if (NAMES.includes(key)) return [key, asTyped(named(value))];
      return [key, key === 'text' && isNotice ? withoutTags(value) : asTyped(value)];
    }),
  ) as T;
}
