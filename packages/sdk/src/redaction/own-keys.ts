import type { Span } from './detector.ts';
import { KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from './key-format.ts';

// The prefix, the key id, an underscore, then the secret with every base62 character glued to its
// end. No boundary check on either side: in `x<key>y` the span is `<key>y`, so text glued to a
// key never leaves a part of it readable. Case matters, as at sign-in: a key in capitals does not
// sign in. One quantifier per part, so the search stays linear.
const OWN_KEY = new RegExp(
  `${KEY_PREFIX}[0-9A-Za-z]{${KEY_ID_LENGTH}}_[0-9A-Za-z]{${KEY_SECRET_LENGTH},}`,
  'g',
);

/**
 * One Brain's own agent keys in a text, each as one secret span. Not in rules.json, which is
 * generated from gitleaks: redact() adds these to the gitleaks secrets. Pure.
 */
export function findOwnKeys(text: string): Span[] {
  const spans: Span[] = [];
  for (const m of text.matchAll(OWN_KEY)) {
    const start = m.index ?? 0;
    spans.push({ start, end: start + m[0].length, kind: 'secret', rule: 'onebrain-agent-key' });
  }
  return spans;
}
