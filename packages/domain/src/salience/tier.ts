import type { SourceTier, TierInput } from '../types.ts';

export type { SourceTier } from '../types.ts';

/** The tier of a row written before tiers, or by code that set none (D6): an agent's save. */
const UNKNOWN_TIER: SourceTier = 4;

/**
 * The source tier a save gets, from who saves and what the source is (D6, D33). 1 is strongest.
 * Untrusted content is 6 whatever else is true. A session quote is 2 inside tool output and 3 in
 * conversation. An import is 5. A save, and an upload (createSource stores its tier, task 171), is
 * 1 when a person makes it in the web app: 'rest', which authenticate sets only for a token the
 * issuer gave the web app. Through the CLI, MCP, the Mac app (it signs in with the CLI's client, so
 * the server cannot tell it from the CLI) or any other bearer token ('api') it is 4, like an
 * agent's: that is where coding agents and AI clients write with the person's login (I22).
 */
export function tierFor(input: TierInput): SourceTier {
  if (input.untrusted) return 6;
  switch (input.sourceKind) {
    case 'session':
      return input.toolOutput ? 2 : 3;
    case 'import':
      return 5;
    default:
      return input.callerKind === 'user' && input.via === 'rest' ? 1 : UNKNOWN_TIER;
  }
}

/** The tier of a stored memory: its source_tier, or 4 when the row has none. */
export function tierOf(row: { sourceTier: number | null }): SourceTier {
  const tier = row.sourceTier;
  return tier !== null && Number.isInteger(tier) && tier >= 1 && tier <= 6
    ? (tier as SourceTier)
    : UNKNOWN_TIER;
}
