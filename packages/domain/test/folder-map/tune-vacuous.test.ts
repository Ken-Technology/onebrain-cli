// From a second review (DEV-20545), a nit, kept as a regression test.
//
// The per-folder bar (foldersHold, tune.ts) holds vacuously for a folder the chosen point routes
// nothing into: share(0, 0) is 1. Such a folder is still pickable (tunePickable counts the
// memories filed there, not the ones routed there), so once the switch is on a save that clears the
// floor for it is filed there although the tuning never measured a single pick of it. Here sales
// holds 60 held-out memories a half, and 100 engineering memories a half score sales best the same
// way: any point that routes by sales sends it 100 wrong of 160 (0.375). The tuning passes at a
// margin that routes nothing into sales, and leaves sales pickable: a live save that clears the
// margin for sales is filed there, where the held-out memories say most such saves are wrong.
import { describe, expect, it } from 'vitest';
import type { Held } from '../../src/folder-map/tune.ts';
import { tune } from '../../src/folder-map/tune.ts';

const ENG = '00000000-0000-4000-8000-000000000001';
const SALES = '00000000-0000-4000-8000-000000000003';

function sample(): Held[] {
  const held: Held[] = [];
  const add = (folderId: string, half: 0 | 1, n: number, eng: number, sales: number) => {
    for (let i = 0; i < n; i += 1) {
      held.push({
        folderId,
        sensitive: false,
        half,
        scored: [
          { folderId: ENG, score: eng, blocks: false },
          { folderId: SALES, score: sales, blocks: false },
        ],
      });
    }
  };
  for (const half of [0, 1] as const) {
    add(ENG, half, 840, 0.9, 0.4); // clearly engineering
    add(ENG, half, 100, 0.6, 0.7); // engineering memories that look like sales
    add(SALES, half, 60, 0.6, 0.7); // sales' own: 60 a half, so sales is pickable
  }
  return held;
}

describe('rvE2-tune: a folder similarity may pick has its own bar measured', () => {
  it('does not leave a folder pickable that the passing point never routed into', () => {
    const tuning = tune(sample());
    expect(tuning.floor).not.toBeNull();
    const sales = tuning.folders.find((f) => f.folderId === SALES);
    // Before the fix: pickable true with routedHere 0.
    expect(sales?.pickable && sales.routedHere === 0).toBe(false);
  });
});
