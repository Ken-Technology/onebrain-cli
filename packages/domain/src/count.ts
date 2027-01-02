/**
 * A number an admin page shows of a big table is exact below this. From here on it is an estimate, and
 * never below this, so the number alone tells. exact_below() in packages/db/sql/369-counts.sql says the
 * same, and why.
 */
export const EXACT_BELOW = 1_000;

/**
 * Such a number in words: "340", "roughly 19,000". An estimate is good to about 3%, so it shows two
 * digits. `estimate` for a part of one, which may be small: "roughly 340".
 */
export const countText = (n: number, estimate = n >= EXACT_BELOW): string =>
  estimate
    ? `roughly ${Number(n.toPrecision(2)).toLocaleString('en-US')}`
    : n.toLocaleString('en-US');

/** countText with what it counts. */
export const memoriesText = (n: number, estimate?: boolean): string =>
  `${countText(n, estimate)} ${n === 1 ? 'memory' : 'memories'}`;
