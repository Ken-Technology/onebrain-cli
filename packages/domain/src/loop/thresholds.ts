import type { Env } from '@onebrain/core';

/** The loop's numbers. The quality check fixes them; LOOP_THRESHOLDS overrides them by name. */
export const DEFAULT_THRESHOLDS = {
  windowTokens: 12_000,
  toolOutputMax: 1_500,
  toolOutputKeep: 500,
  // A tool call of more than three lines (a script, a text the assistant wrote) is cut over this
  // many characters, to toolOutputKeep at each end.
  toolCallMax: 2_000,
  // Of tool output over toolOutputMax, the end that is kept: shorter than its start, where what a
  // command printed is most often said (cutMiddle).
  toolOutputEnd: 100,
  // A tool call of at most three lines (a command, a path, a query) keeps this many characters,
  // from its start (transcript.ts, COMMAND_LINES).
  toolCommandKeep: 120,
  maxItems: 8,
  itemTextMax: 500,
  quoteMax: 300,
  mergeFloor: 0.8,
  mergeNeighbours: 5,
  targetFloor: 0.55,
  targetsPerMemory: 3,
  draftMinWaiting: 3,
  draftMaxWaitDays: 7,
  redraftAfter: 3,
  newFileMin: 8,
  newSkillMin: 5,
  newSkillSessions: 3,
  clusterFloor: 0.7,
  firstPassGroups: 20,
  tickSources: 200,
  callTimeoutMs: 60_000,
  fallbackFailures: 3,
  fallbackWindowMs: 600_000,
  // S-tier memory. The verifier and the gate (D7, D8):
  verifyMinConfidence: 0.7,
  verifierMinPrecision: 0.9,
  verifierMinItems: 100,
  gateAttempts: 3,
  settlePerTick: 20,
  // Self-revert, file re-verification, the skill check, verify on use (D9, D11, D12, D22):
  revertSignals: 2,
  // 100 years: a file's age alone never makes it overdue, since no step renews a file any more
  // (DEV-32643). Its own review date still does.
  reverifyDays: 36_500,
  reverifyPerTick: 5,
  skillCheckSessions: 5,
  verifyUseDays: 30,
  // The dream pass (D10) and the daily accuracy sample (D36):
  dreamMinNew: 50,
  dreamQuietMinutes: 60,
  dreamEveryHours: 24,
  archiveDays: 90,
  judgeMemories: 20,
  judgeChanges: 10,
};
export type Thresholds = typeof DEFAULT_THRESHOLDS;

/**
 * The spec's floors for the verifier (D8): LOOP_THRESHOLDS may raise them, never lower them. A
 * lower value is taken as the floor.
 */
const FLOORS = {
  verifyMinConfidence: DEFAULT_THRESHOLDS.verifyMinConfidence,
  verifierMinPrecision: DEFAULT_THRESHOLDS.verifierMinPrecision,
  verifierMinItems: DEFAULT_THRESHOLDS.verifierMinItems,
} as const;

/** Names an older LOOP_THRESHOLDS may still set, accepted and ignored (pendingPerFolder: S-tier D1). */
const RETIRED = ['pendingPerFolder'];

/**
 * The defaults with LOOP_THRESHOLDS over them. A name that is not a threshold is a typo, so it
 * throws, unless it is RETIRED, which is dropped; the message lists the real names and repeats
 * nothing of the setting. The verifier's floors (FLOORS) are kept whatever the setting says. Token
 * counts for windows use Math.ceil(chars / 4): no tokenizer package.
 */
export function thresholds(env: Pick<Env, 'LOOP_THRESHOLDS'>): Thresholds {
  const names = Object.keys(DEFAULT_THRESHOLDS);
  const unknown = Object.keys(env.LOOP_THRESHOLDS).filter(
    (key) => !names.includes(key) && !RETIRED.includes(key),
  );
  if (unknown.length > 0) {
    const what =
      unknown.length === 1
        ? '1 name that is not a threshold'
        : `${unknown.length} names that are not thresholds`;
    throw new Error(`LOOP_THRESHOLDS has ${what}. The thresholds are: ${names.join(', ')}`);
  }
  const set = Object.fromEntries(
    Object.entries(env.LOOP_THRESHOLDS).filter(([key]) => !RETIRED.includes(key)),
  );
  const merged: Thresholds = { ...DEFAULT_THRESHOLDS, ...set };
  for (const [name, floor] of Object.entries(FLOORS) as [keyof typeof FLOORS, number][]) {
    merged[name] = Math.max(merged[name], floor);
  }
  return merged;
}

/**
 * The thresholds a source's windows depend on, and nothing else of them (cutWindows): the size of
 * a window and how tool calls and tool output are cut. An extraction row keeps the ones its source
 * was queued under (extractions.cut), because a row names its window by ordinal only: cut with
 * other numbers, the same ordinal is another passage, and what lies between the window one row
 * read and the window the next one reads is never read (DEV-35567). A name left out is read as
 * transcript.ts reads it: toolCallMax as toolOutputMax, toolOutputEnd as toolOutputKeep, and with
 * no toolCommandKeep a short call is cut like any other.
 */
export type WindowCut = Pick<Thresholds, 'windowTokens' | 'toolOutputMax' | 'toolOutputKeep'> &
  Partial<Pick<Thresholds, 'toolCallMax' | 'toolOutputEnd' | 'toolCommandKeep'>>;

/** The cut a source queued now is read with, on every row of it: today's thresholds. */
export function cutNow(env: Pick<Env, 'LOOP_THRESHOLDS'>): WindowCut {
  const t = thresholds(env);
  return {
    windowTokens: t.windowTokens,
    toolOutputMax: t.toolOutputMax,
    toolOutputKeep: t.toolOutputKeep,
    toolCallMax: t.toolCallMax,
    toolOutputEnd: t.toolOutputEnd,
    toolCommandKeep: t.toolCommandKeep,
  };
}

/** toolOutputMax before DEV-35567, which cut a tool call at it too. */
const TOOL_OUTPUT_MAX_BEFORE = 2_000;

/**
 * The cut of a row with none of its own: one queued before rows kept theirs. Until then tool
 * output and every tool call were cut over one toolOutputMax (2,000 unless LOOP_THRESHOLDS named
 * another) to toolOutputKeep at each end, so the three names that came with DEV-35567 are left
 * out, whatever the setting says of them now. The window's size and toolOutputKeep are read as
 * today: that change left both as they were.
 */
export function cutBefore(env: Pick<Env, 'LOOP_THRESHOLDS'>): WindowCut {
  const t = thresholds(env);
  return {
    windowTokens: t.windowTokens,
    toolOutputMax: env.LOOP_THRESHOLDS.toolOutputMax ?? TOOL_OUTPUT_MAX_BEFORE,
    toolOutputKeep: t.toolOutputKeep,
  };
}
