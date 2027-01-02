import { describe, expect, it } from 'vitest';
import { decide, type Scored } from '../../src/folder-map/decide.ts';

const team = (folderId: string, score: number): Scored => ({ folderId, score, blocks: false });
const sensitive = (folderId: string, score: number): Scored => ({ folderId, score, blocks: true });

describe('decide', () => {
  it('picks the best folder when it clears the floor and beats the second by the margin', () => {
    expect(decide([team('eng', 0.8), team('sales', 0.5)], 0.6, 0.1)).toEqual({
      pick: 'eng',
      blocked: false,
    });
    // Alone, nothing is second.
    expect(decide([team('eng', 0.8)], 0.6, 0.1).pick).toBe('eng');
    // Exactly the floor and exactly the margin both hold.
    expect(decide([team('eng', 0.6), team('sales', 0.5)], 0.6, 0.1).pick).toBe('eng');
  });

  it('picks nothing under the floor', () => {
    expect(decide([team('eng', 0.59), team('sales', 0.1)], 0.6, 0.1)).toEqual({
      pick: null,
      blocked: false,
    });
  });

  it('picks nothing when the second is inside the margin', () => {
    expect(decide([team('eng', 0.8), team('sales', 0.75)], 0.6, 0.1)).toEqual({
      pick: null,
      blocked: false,
    });
    expect(decide([team('sales', 0.75), team('eng', 0.8)], 0.6, 0.1).pick).toBeNull();
  });

  it('picks nothing when a blocking folder scores best', () => {
    expect(decide([team('eng', 0.7), sensitive('finance', 0.9)], 0.6, 0.1)).toEqual({
      pick: null,
      blocked: true,
    });
  });

  it('picks nothing when a blocking folder is within the margin of the best', () => {
    expect(decide([team('eng', 0.8), sensitive('finance', 0.72)], 0.6, 0.1)).toEqual({
      pick: null,
      blocked: true,
    });
    // Further than the margin under the best, it does not block.
    expect(decide([team('eng', 0.8), sensitive('finance', 0.69)], 0.6, 0.1).pick).toBe('eng');
  });

  it('never picks a blocking folder, alone or best', () => {
    expect(decide([sensitive('finance', 0.99)], 0.6, 0.1).pick).toBeNull();
    expect(decide([sensitive('finance', 0.99), team('eng', 0.2)], 0.6, 0.1).pick).toBeNull();
  });

  it('picks nothing with no folder, and skips a score that is not a number', () => {
    expect(decide([], 0.6, 0.1)).toEqual({ pick: null, blocked: false });
    expect(decide([team('eng', Number.NaN), team('sales', 0.9)], 0.6, 0.1).pick).toBe('sales');
  });

  it('breaks a tie by the smaller folder id, whatever the order', () => {
    expect(decide([team('b', 0.8), team('a', 0.8)], 0.6, 0).pick).toBe('a');
    expect(decide([team('a', 0.8), team('b', 0.8)], 0.6, 0).pick).toBe('a');
  });
});
