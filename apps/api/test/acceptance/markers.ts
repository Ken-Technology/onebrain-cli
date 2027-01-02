import { randomBytes } from 'node:crypto';

/**
 * A random marker an acceptance file stores and then looks for: `mk`, 16 letters from `g` to `v`
 * (one per random byte, 64 bits in all) and a closing `k`, all lower case. Pinned by
 * apps/api/test/acceptance-markers.test.ts.
 * - No digit: the masking (packages/domain/src/redaction/pii.ts) rewrites a Luhn-valid run of 13
 *   to 19 digits that stands alone as `[redacted:card]`, and a marker keeps clear of every such
 *   rule.
 * - One word Postgres's `english` configuration keeps whole: a word of letters is stemmed, and no
 *   suffix the English stemmer strips ends in `k`. 62-hostile-db.test.ts finds each marker in
 *   chunks.search, which holds word stems.
 */
export const marker = (): string =>
  `mk${[...randomBytes(16)].map((byte) => String.fromCharCode(103 + (byte % 16))).join('')}k`;
