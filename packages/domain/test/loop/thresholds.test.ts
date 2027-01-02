import { loadEnv } from '@onebrain/core';
import { expect, it } from 'vitest';
import { DEFAULT_THRESHOLDS, thresholds } from '../../src/loop/thresholds.ts';

it('has the defaults of the spec', () => {
  expect(thresholds(loadEnv({}))).toEqual(DEFAULT_THRESHOLDS);
  expect(DEFAULT_THRESHOLDS).toMatchObject({
    windowTokens: 12_000,
    maxItems: 8,
    itemTextMax: 500,
    quoteMax: 300,
    draftMinWaiting: 3,
    draftMaxWaitDays: 7,
    newFileMin: 8,
    newSkillMin: 5,
    newSkillSessions: 3,
    firstPassGroups: 20,
    tickSources: 200,
    callTimeoutMs: 60_000,
    fallbackFailures: 3,
    fallbackWindowMs: 600_000,
    verifyMinConfidence: 0.7,
    verifierMinPrecision: 0.9,
    verifierMinItems: 100,
    gateAttempts: 3,
    settlePerTick: 20,
    revertSignals: 2,
    reverifyDays: 36_500,
    reverifyPerTick: 5,
    skillCheckSessions: 5,
    verifyUseDays: 30,
    dreamMinNew: 50,
    dreamQuietMinutes: 60,
    dreamEveryHours: 24,
    archiveDays: 90,
    judgeMemories: 20,
    judgeChanges: 10,
  });
});

it('merges LOOP_THRESHOLDS over the defaults, and refuses a name that is not a threshold', () => {
  const merged = thresholds(loadEnv({ LOOP_THRESHOLDS: '{"mergeFloor":0.9,"draftMinWaiting":4}' }));
  expect(merged).toEqual({ ...DEFAULT_THRESHOLDS, mergeFloor: 0.9, draftMinWaiting: 4 });
  expect(() => thresholds(loadEnv({ LOOP_THRESHOLDS: '{"mergeFlor":0.9}' }))).toThrow(
    /^LOOP_THRESHOLDS has 1 name that is not a threshold\. The thresholds are: windowTokens, /,
  );
});

it('accepts the retired pendingPerFolder from an old setting and drops it (S-tier D1)', () => {
  expect(DEFAULT_THRESHOLDS).not.toHaveProperty('pendingPerFolder');
  const merged = thresholds(loadEnv({ LOOP_THRESHOLDS: '{"pendingPerFolder":20,"maxItems":6}' }));
  expect(merged).toEqual({ ...DEFAULT_THRESHOLDS, maxItems: 6 });
});

it("never lowers the verifier's floors below the spec's (D8): raising them is allowed", () => {
  const lowered = thresholds(
    loadEnv({
      LOOP_THRESHOLDS:
        '{"verifyMinConfidence":0.1,"verifierMinPrecision":0.5,"verifierMinItems":3,"gateAttempts":5}',
    }),
  );
  expect(lowered).toMatchObject({
    verifyMinConfidence: 0.7,
    verifierMinPrecision: 0.9,
    verifierMinItems: 100,
    gateAttempts: 5, // not a floor of the spec: taken as given
  });
  const raised = thresholds(
    loadEnv({
      LOOP_THRESHOLDS:
        '{"verifyMinConfidence":0.8,"verifierMinPrecision":0.95,"verifierMinItems":200}',
    }),
  );
  expect(raised).toMatchObject({
    verifyMinConfidence: 0.8,
    verifierMinPrecision: 0.95,
    verifierMinItems: 200,
  });
});
