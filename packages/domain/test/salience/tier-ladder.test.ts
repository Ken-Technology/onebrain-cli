import { describe, expect, it } from 'vitest';
import { ladderWinner } from '../../src/salience/ladder.ts';
import { tierFor, tierOf } from '../../src/salience/tier.ts';
import { DEDUPE_SIMILARITY, RECALL_FLOOR_DEFAULT, WEIGHTS } from '../../src/salience/weights.ts';

describe('WEIGHTS', () => {
  it('holds every number of the confidence table', () => {
    expect(WEIGHTS.tierBase).toEqual({ 1: 0.75, 2: 0.65, 3: 0.55, 4: 0.5, 5: 0.45, 6: 0.2 });
    expect(WEIGHTS.personTurn).toBe(0.6);
    expect(WEIGHTS.fileBase).toBe(0.75);
    expect(WEIGHTS.verification).toBe(0.15);
    expect(WEIGHTS.corroboration).toEqual({ max: 0.1, full: 3 });
    expect(WEIGHTS.use).toEqual({ max: 0.1, full: 5 });
    expect(WEIGHTS.decay).toEqual({ fromTier: 4, halfLifeDays: 30 });
    expect(WEIGHTS.reach).toEqual({ max: 0.05, full: 5 });
    expect(WEIGHTS.outcomes).toEqual({ wrongEach: 0.15, wrongMax: 0.45 });
    expect(WEIGHTS.overduePenalty).toBe(0.15);
    expect(WEIGHTS.caps).toEqual({
      untrusted: 0.3,
      unsupported: 0.3,
      capped: 0.4,
      contradicted: 0.5,
    });
    expect(WEIGHTS.scoreFloor).toBe(0.5);
  });

  it('keeps the two numbers the API side reads', () => {
    expect(RECALL_FLOOR_DEFAULT).toBe(0.6);
    expect(DEDUPE_SIMILARITY).toBe(0.95);
  });
});

describe('tierFor', () => {
  const person = { callerKind: 'user', via: 'rest' } as const;
  const agent = { callerKind: 'agent', via: 'rest' } as const;

  it('gives a person tier 1 only in the web app', () => {
    expect(tierFor({ sourceKind: 'agent_save', callerKind: 'user', via: 'rest' })).toBe(1);
  });

  it('gives a save through the CLI, MCP, the Mac app, a script or no channel tier 4, also when a person is signed in', () => {
    // The Mac app signs in with the CLI's client: the server cannot tell it from the CLI (I22).
    for (const via of ['cli', 'mcp', 'desktop', 'api', null]) {
      expect(tierFor({ sourceKind: 'agent_save', callerKind: 'user', via })).toBe(4);
    }
  });

  it('gives an agent save tier 4 on every channel', () => {
    for (const via of ['rest', 'desktop', 'cli', 'mcp', null]) {
      expect(tierFor({ sourceKind: 'agent_save', callerKind: 'agent', via })).toBe(4);
    }
  });

  it('gives an upload tier 1 only from a person in the web app, and 4 from anyone else (task 171)', () => {
    expect(tierFor({ sourceKind: 'upload', ...person })).toBe(1);
    expect(tierFor({ sourceKind: 'upload', ...agent })).toBe(4);
    // A person's upload through the CLI, MCP, the Mac app or any other token is an agent's (I22).
    for (const via of ['cli', 'mcp', 'desktop', 'api', null]) {
      expect(tierFor({ sourceKind: 'upload', callerKind: 'user', via })).toBe(4);
    }
  });

  it('gives an import tier 5, whoever sends it', () => {
    expect(tierFor({ sourceKind: 'import', ...person })).toBe(5);
    expect(tierFor({ sourceKind: 'import', ...agent })).toBe(5);
  });

  it('gives a session quote tier 2 inside tool output and tier 3 in conversation', () => {
    expect(tierFor({ sourceKind: 'session', ...agent, toolOutput: true })).toBe(2);
    expect(tierFor({ sourceKind: 'session', ...agent, toolOutput: false })).toBe(3);
    expect(tierFor({ sourceKind: 'session', ...agent })).toBe(3);
  });

  it('gives anything untrusted tier 6, before every other rule', () => {
    expect(tierFor({ sourceKind: 'agent_save', ...person, untrusted: true })).toBe(6);
    expect(tierFor({ sourceKind: 'upload', ...person, untrusted: true })).toBe(6);
    expect(tierFor({ sourceKind: 'session', ...agent, toolOutput: true, untrusted: true })).toBe(6);
    expect(tierFor({ sourceKind: 'import', ...agent, untrusted: true })).toBe(6);
  });
});

describe('tierOf', () => {
  it('returns the stored tier', () => {
    for (const tier of [1, 2, 3, 4, 5, 6]) expect(tierOf({ sourceTier: tier })).toBe(tier);
  });

  it('reads a row with no tier, or one out of range, as tier 4', () => {
    expect(tierOf({ sourceTier: null })).toBe(4);
    expect(tierOf({ sourceTier: 0 })).toBe(4);
    expect(tierOf({ sourceTier: 7 })).toBe(4);
    expect(tierOf({ sourceTier: 2.5 })).toBe(4);
  });
});

describe('ladderWinner', () => {
  const march = new Date('2026-03-01T00:00:00Z');
  const april = new Date('2026-04-01T00:00:00Z');

  it('lets the lower tier number win, also against a newer source', () => {
    expect(ladderWinner({ tier: 1, at: march }, { tier: 4, at: april })).toBe('a');
    expect(ladderWinner({ tier: 4, at: april }, { tier: 1, at: march })).toBe('b');
  });

  it('lets the newer source win on the same tier', () => {
    expect(ladderWinner({ tier: 3, at: april }, { tier: 3, at: march })).toBe('a');
    expect(ladderWinner({ tier: 3, at: march }, { tier: 3, at: april })).toBe('b');
  });

  it('says newer_low when tier and time cannot separate them', () => {
    expect(ladderWinner({ tier: 3, at: march }, { tier: 3, at: new Date(march) })).toBe(
      'newer_low',
    );
  });
});
