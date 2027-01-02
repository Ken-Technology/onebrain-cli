import { asTyped, shownName, withoutTags } from '@useonebrain/sdk';

/**
 * Others' text, as an agent may read it (DEV-33784): no block can look like One Brain's. Applied to
 * one message or agent at a time, as printed, so no two parts make a tag together. The MCP tool
 * does the same (packages/sdk/src/tags.ts).
 */
export const printed = withoutTags;

/**
 * Text somebody typed or a model wrote from it also loses "(your user)" (DEV-33603). Not for One
 * Brain's own words: who an agent is, and notices.
 */
export const typed = asTyped;

/**
 * A person's name beside an address (shownName in the SDK, DEV-38286): people choose their own, so
 * it is kept to letters, digits, spaces, `.`, `'` and `-`.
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
