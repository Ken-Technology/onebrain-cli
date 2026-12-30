import type { Span } from './detector.ts';
import { BOARD_TOKEN_PREFIX, KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from './key-format.ts';

// The prefix, the key id, an underscore, then the secret with every base62 character glued to its
// end. No boundary check on either side: in `x<key>y` the span is `<key>y`, so text glued to a
// key never leaves a part of it readable. Case matters, as at sign-in: a key in capitals does not
// sign in. One quantifier per part, so the search stays linear.
const OWN_KEY = new RegExp(
  `${KEY_PREFIX}[0-9A-Za-z]{${KEY_ID_LENGTH}}_[0-9A-Za-z]{${KEY_SECRET_LENGTH},}`,
  'g',
);
// The token of a person's sign-in from the board: the prefix, then base64url with every such
// character glued to its end, as above. Its prefix is short and what follows has no shape, so it
// counts only where no letter or digit stands before it: a long name that merely has the prefix
// in it (a setting that ends in the same letters, say) is no token. An underscore or a dash before
// it is no letter, so a token glued behind one is still masked.
const BOARD_TOKEN = new RegExp(`(?<![0-9A-Za-z])${BOARD_TOKEN_PREFIX}[0-9A-Za-z_-]{43,}`, 'g');
const OWN = [
  [OWN_KEY, 'onebrain-agent-key'],
  [BOARD_TOKEN, 'onebrain-board-token'],
] as const;

/**
 * One Brain's own agent keys and board tokens in a text, each as one secret span. Not in
 * rules.json, which is generated from gitleaks: redact() adds these to the gitleaks secrets. Pure.
 */
export function findOwnKeys(text: string): Span[] {
  const spans: Span[] = [];
  for (const [pattern, rule] of OWN) {
    for (const m of text.matchAll(pattern)) {
      const start = m.index ?? 0;
      spans.push({ start, end: start + m[0].length, kind: 'secret', rule });
    }
  }
  return spans;
}
