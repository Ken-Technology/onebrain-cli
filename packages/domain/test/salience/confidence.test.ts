import { describe, expect, it } from 'vitest';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { WEIGHTS } from '../../src/salience/weights.ts';
import type { ConfidenceFactors } from '../../src/types.ts';

const NOW = new Date('2026-11-23T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

/** A memory an agent saved today, with nothing else known about it. */
const memory = (over: Partial<ConfidenceFactors> = {}): ConfidenceFactors => ({
  kind: 'memory',
  tier: 4,
  corroboration: 1,
  verifyState: null,
  verifierConfidence: null,
  uses: 0,
  lastUsedAt: null,
  createdAt: NOW,
  reach: 0,
  wrong: 0,
  overdue: false,
  contradicted: false,
  ...over,
});
const file = (over: Partial<ConfidenceFactors> = {}): ConfidenceFactors =>
  memory({ kind: 'file', tier: 1, ...over });
const value = (factors: ConfidenceFactors) => confidenceOf(factors, NOW).value;

describe('the tier part', () => {
  it('starts each tier at its base', () => {
    expect(value(memory({ tier: 1 }))).toBe(0.75);
    expect(value(memory({ tier: 2 }))).toBe(0.65);
    expect(value(memory({ tier: 3 }))).toBe(0.55);
    expect(value(memory({ tier: 4 }))).toBe(0.5);
    expect(value(memory({ tier: 5 }))).toBe(0.45);
    expect(value(memory({ tier: 6 }))).toBe(0.2);
  });

  it("starts a tier 3 memory at 0.6 when a quote of it is the person's own turn in a session (F8), and no other tier", () => {
    expect(value(memory({ tier: 3, personTurn: true }))).toBe(0.6);
    expect(value(memory({ tier: 3, personTurn: false }))).toBe(0.55);
    expect(value(memory({ tier: 2, personTurn: true }))).toBe(0.65);
    expect(value(memory({ tier: 4, personTurn: true }))).toBe(0.5);
    expect(value(memory({ tier: 6, personTurn: true }))).toBe(0.2);
    expect(confidenceOf(memory({ tier: 3, personTurn: true }), NOW).parts.tier).toBe(0.6);
  });

  it('starts a file and a skill at the file base', () => {
    expect(value(file())).toBe(0.75);
    expect(value(file({ kind: 'skill' }))).toBe(0.75);
  });
});

describe('the verification part', () => {
  it('adds 0.15 times the verifier confidence when supported', () => {
    expect(value(memory({ verifyState: 'supported', verifierConfidence: 0.9 }))).toBe(0.635);
    expect(value(memory({ verifyState: 'supported', verifierConfidence: 0.7 }))).toBe(0.605);
    expect(value(memory({ verifyState: 'supported', verifierConfidence: 1 }))).toBe(0.65);
  });

  it('adds nothing for a supported row with no number, and never more than the full part', () => {
    expect(value(memory({ verifyState: 'supported', verifierConfidence: null }))).toBe(0.5);
    expect(value(memory({ verifyState: 'supported', verifierConfidence: 7 }))).toBe(0.65);
  });

  it('adds nothing while waiting, with no evidence, or never queued', () => {
    expect(value(memory({ verifyState: 'waiting', verifierConfidence: 0.9 }))).toBe(0.5);
    expect(value(memory({ verifyState: 'no_evidence' }))).toBe(0.5);
    expect(value(memory({ verifyState: null }))).toBe(0.5);
  });
});

describe('the corroboration part', () => {
  it('adds a third of 0.1 for each source beyond the first, up to three', () => {
    expect(value(memory({ tier: 3, corroboration: 1 }))).toBe(0.55);
    expect(value(memory({ tier: 3, corroboration: 2 }))).toBe(0.5833);
    expect(value(memory({ tier: 3, corroboration: 3 }))).toBe(0.6167);
    expect(value(memory({ tier: 3, corroboration: 4 }))).toBe(0.65);
    expect(value(memory({ tier: 3, corroboration: 10 }))).toBe(0.65);
  });

  it('adds nothing for a count below one', () => {
    expect(value(memory({ tier: 3, corroboration: 0 }))).toBe(0.55);
  });
});

describe('the use part and its decay', () => {
  it('adds a fifth of 0.1 for each use, up to five', () => {
    expect(value(memory({ tier: 1, uses: 2, lastUsedAt: NOW }))).toBe(0.79);
    expect(value(memory({ tier: 1, uses: 5, lastUsedAt: NOW }))).toBe(0.85);
    expect(value(memory({ tier: 1, uses: 50, lastUsedAt: NOW }))).toBe(0.85);
  });

  it('halves for an unconfirmed memory every 30 days since its last use', () => {
    const used = (days: number) => memory({ uses: 5, lastUsedAt: daysAgo(days) });
    expect(value(used(0))).toBe(0.6);
    expect(value(used(30))).toBe(0.55);
    expect(value(used(60))).toBe(0.525);
  });

  it('counts from createdAt when the memory was never used', () => {
    expect(value(memory({ uses: 5, lastUsedAt: null, createdAt: daysAgo(30) }))).toBe(0.55);
  });

  it('does not grow for a last use in the future', () => {
    expect(value(memory({ uses: 5, lastUsedAt: daysAgo(-10) }))).toBe(0.6);
  });

  it('decays tier 5 and tier 6 the same way', () => {
    expect(value(memory({ tier: 5, uses: 5, lastUsedAt: daysAgo(30) }))).toBe(0.5);
    expect(confidenceOf(memory({ tier: 6, uses: 5, lastUsedAt: daysAgo(30) }), NOW).parts.use).toBe(
      0.05,
    );
  });

  it('never decays a tier 1, 2 or 3 memory', () => {
    const old = (tier: 1 | 2 | 3) => memory({ tier, uses: 5, lastUsedAt: daysAgo(365) });
    expect(value(old(1))).toBe(0.85);
    expect(value(old(2))).toBe(0.75);
    expect(value(old(3))).toBe(0.65);
  });

  it('never decays a memory with a second source', () => {
    expect(value(memory({ corroboration: 2, uses: 5, lastUsedAt: daysAgo(60) }))).toBe(0.6333);
  });

  it('never decays a file', () => {
    expect(value(file({ uses: 5, lastUsedAt: daysAgo(365) }))).toBe(0.85);
  });
});

describe('the reach part', () => {
  it('adds a fifth of 0.05 for each principal or citing file, up to five', () => {
    expect(value(memory({ reach: 3 }))).toBe(0.53);
    expect(value(memory({ reach: 5 }))).toBe(0.55);
    expect(value(memory({ reach: 9 }))).toBe(0.55);
  });
});

describe('the outcomes part', () => {
  it('is 0, not -0, for an item nobody marked wrong', () => {
    expect(confidenceOf(memory(), NOW).parts.outcomes).toBe(0);
  });

  it('takes 0.15 for each wrong signal, at most 0.45 in all, so signals repeated without end cannot sink a memory', () => {
    expect(value(memory({ wrong: 1 }))).toBe(0.35);
    expect(value(memory({ wrong: 2 }))).toBe(0.2);
    expect(value(memory({ wrong: 3 }))).toBe(0.05);
    expect(value(memory({ wrong: 5 }))).toBe(0.05);
    expect(value(memory({ tier: 1, wrong: 40 }))).toBe(0.3);
    expect(confidenceOf(memory({ tier: 1, wrong: 40 }), NOW).parts.outcomes).toBe(-0.45);
  });
});

describe('the overdue part', () => {
  it('takes 0.15 from a file past its review date', () => {
    expect(value(file({ overdue: true }))).toBe(0.6);
    expect(value(file({ overdue: false }))).toBe(0.75);
  });
});

describe('the caps', () => {
  const everything = {
    corroboration: 4,
    verifyState: 'supported',
    verifierConfidence: 1,
    uses: 5,
    lastUsedAt: NOW,
    reach: 5,
  } as const;

  it('holds a tier 6 memory at 0.3 with every bonus', () => {
    const result = confidenceOf(memory({ tier: 6, ...everything }), NOW);
    // 0.2 + 0.15 + 0.1 + 0.1 + 0.05 = 0.6 before the cap.
    expect(Object.values(result.parts).reduce((sum, part) => sum + part, 0)).toBeCloseTo(0.6, 4);
    expect(result.value).toBe(0.3);
    expect(result.value).toBeLessThan(0.6);
  });

  it('holds an unsupported memory at 0.3', () => {
    expect(value(memory({ tier: 1, verifyState: 'unsupported', verifierConfidence: 0.9 }))).toBe(
      0.3,
    );
  });

  it('holds a save made at the spend cap at 0.4 until the verifier has run', () => {
    expect(value(memory({ tier: 4, verifyState: 'capped' }))).toBe(0.4);
    expect(value(memory({ tier: 1, verifyState: 'capped' }))).toBe(0.4);
  });

  it('holds a contradicted memory at 0.5', () => {
    expect(value(memory({ tier: 1, contradicted: true }))).toBe(0.5);
  });

  it('never raises a value', () => {
    expect(value(memory({ tier: 6, contradicted: true }))).toBe(0.2);
    expect(value(memory({ tier: 4, wrong: 2, verifyState: 'capped' }))).toBe(0.2);
  });

  it('applies the lowest cap that holds', () => {
    expect(value(memory({ tier: 6, verifyState: 'capped', contradicted: true }))).toBe(0.2);
    expect(
      value(memory({ tier: 1, ...everything, verifyState: 'capped', contradicted: true })),
    ).toBe(0.4);
  });

  it('clamps to 1', () => {
    // 0.75 + 0.15 + 0.1 + 0.1 + 0.05 = 1.15
    expect(value(memory({ tier: 1, ...everything }))).toBe(1);
  });
});

describe('the parts', () => {
  it('are the seven contributions before the caps', () => {
    const result = confidenceOf(
      memory({
        tier: 1,
        corroboration: 2,
        verifyState: 'unsupported',
        uses: 5,
        lastUsedAt: NOW,
        reach: 5,
        wrong: 1,
        overdue: true,
      }),
      NOW,
    );
    expect(result.parts).toEqual({
      tier: 0.75,
      verification: 0,
      corroboration: 0.0333,
      use: 0.1,
      reach: 0.05,
      outcomes: -0.15,
      overdue: -0.15,
    });
    expect(result.value).toBe(0.3);
  });
});

describe('the numbers the project rests on', () => {
  it('ranks a tier 4 memory read 5 times by 3 principals above an equal one never used', () => {
    const used = value(memory({ uses: 5, reach: 3, lastUsedAt: NOW }));
    const unused = value(memory());
    expect(used).toBe(0.63);
    expect(unused).toBe(0.5);
    const fused = 0.0164; // the same fused score for both
    expect(fused * (WEIGHTS.scoreFloor + used)).toBeGreaterThan(
      fused * (WEIGHTS.scoreFloor + unused),
    );
  });

  it('puts a person save over the recall floor on the day it is saved', () => {
    expect(value(memory({ tier: 1 }))).toBeGreaterThanOrEqual(0.6);
  });

  it('puts an agent save over the floor once verified, and not before', () => {
    expect(value(memory())).toBeLessThan(0.6);
    expect(
      value(memory({ verifyState: 'supported', verifierConfidence: 0.9 })),
    ).toBeGreaterThanOrEqual(0.6);
    expect(
      value(memory({ verifyState: 'supported', verifierConfidence: 0.7 })),
    ).toBeGreaterThanOrEqual(0.6);
  });

  it('puts what the person typed in a session at the floor on the day it is saved (F8)', () => {
    expect(value(memory({ tier: 3, personTurn: true }))).toBeGreaterThanOrEqual(0.6);
  });

  it('keeps a single-source conversation memory under the floor', () => {
    expect(value(memory({ tier: 3 }))).toBeLessThan(0.6);
    expect(value(memory({ tier: 3, corroboration: 3 }))).toBeGreaterThanOrEqual(0.6);
    expect(value(memory({ tier: 2 }))).toBeGreaterThanOrEqual(0.6);
  });
});
