// The contract of the S-tier loop's exports: only what stays true however a function is written.
import { loadEnv } from '@onebrain/core';
import { expect, it } from 'vitest';
import * as domain from '../src/index.ts';

const exported = domain as Record<string, unknown>;

it('exports every S-tier loop function', () => {
  const names = [
    'gateImprovement',
    'loadGated',
    'dropImprovement',
    'deferImprovement',
    'gatePrivate',
    'privateStatus',
    'gateSkill',
    'gateNewFile',
    'gateLegacy',
    'reviewFolderStatus',
    'isCalibrated',
    'verifierEndpoint',
    'verify',
    'verifyMemory',
    'settleDeferred',
    'revertChanges',
    'fixDerived',
    'reverifyFiles',
    'prepareFix',
    'applyFix',
    'prepareReverify',
    'applyReverify',
    'screenCandidates',
    'candidateTier',
    'quarantined',
    'recordCited',
    'rollupUsage',
    'dreamTick',
    'runDream',
    'mergeDuplicates',
    'linkDuplicates',
    'settleContradictions',
    'rewriteTimeBound',
    'archiveUnused',
    'judgeQuality',
    'rollupQuality',
    'runErasure',
    'eraseFromFiles',
    'contextPrefix',
    'backfillContext',
  ];
  expect(names.filter((name) => typeof exported[name] !== 'function')).toEqual([]);
  expect(exported.CONTEXT_VERSION).toBe(1);
});

it('lists the five dream steps in the order they run', () => {
  const steps = exported.DREAM_STEPS as readonly (readonly [string, unknown])[];
  expect(steps.map(([name]) => name)).toEqual([
    'mergeDuplicates',
    'linkDuplicates',
    'settleContradictions',
    'rewriteTimeBound',
    'archiveUnused',
  ]);
  expect(steps.every(([, step]) => typeof step === 'function')).toBe(true);
});

it('has the sixteen S-tier thresholds, each a number LOOP_THRESHOLDS can override', () => {
  const names = [
    'verifyMinConfidence',
    'verifierMinPrecision',
    'verifierMinItems',
    'gateAttempts',
    'settlePerTick',
    'revertSignals',
    'reverifyDays',
    'reverifyPerTick',
    'skillCheckSessions',
    'verifyUseDays',
    'dreamMinNew',
    'dreamQuietMinutes',
    'dreamEveryHours',
    'archiveDays',
    'judgeMemories',
    'judgeChanges',
  ];
  const defaults = exported.DEFAULT_THRESHOLDS as Record<string, unknown>;
  expect(names.filter((name) => typeof defaults[name] !== 'number')).toEqual([]);
  const read = exported.thresholds as (env: unknown) => Record<string, number>;
  expect(read(loadEnv({ LOOP_THRESHOLDS: '{"gateAttempts":5}' })).gateAttempts).toBe(5);
});
