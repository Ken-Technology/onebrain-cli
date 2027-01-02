// From a review (DEV-20545), finding 3 (S2), kept as a regression test.
//
// tune() measured one pooled precision over the held-out memories. The hold-out is the newest
// 4,000 held-out filed memories, so its mix is the workspace's: in a large workspace most
// memories can sit in one folder, here engineering. A small folder whose memories the profiles confuse
// with engineering then costs the pooled precision almost nothing: in the reviewer's sample every
// memory of company that the pick routed went to engineering, and the tuning turned similarity
// on. The bar now holds per folder, and a folder with too few held-out memories is never a pick.
import { describe, expect, it } from 'vitest';
import { decide } from '../../src/folder-map/decide.ts';
import type { Held } from '../../src/folder-map/tune.ts';
import { TUNE_MIN_FOLDER, tune } from '../../src/folder-map/tune.ts';

const ENG = '00000000-0000-4000-8000-000000000001';
const COMPANY = '00000000-0000-4000-8000-000000000002';
const SALES = '00000000-0000-4000-8000-000000000003';
const WEBSITE = '00000000-0000-4000-8000-000000000004';

type Scores = Record<string, number>;
const memories = (n: number, folderId: string, scores: Scores): Held[] =>
  ([0, 1] as const).flatMap((half) =>
    Array.from({ length: n }, () => ({
      folderId,
      sensitive: false,
      half,
      scored: Object.entries(scores).map(([id, score]) => ({ folderId: id, score, blocks: false })),
    })),
  );

/** The reviewer's sample: 980 engineering and 20 company memories a half. */
function sample(): Held[] {
  return [
    // Clearly engineering.
    ...memories(980, ENG, { [ENG]: 0.9, [COMPANY]: 0.55, [SALES]: 0.5 }),
    // 2%: every one looks more like engineering than like company.
    ...memories(20, COMPANY, { [ENG]: 0.85, [COMPANY]: 0.6, [SALES]: 0.5 }),
  ];
}

/** Where a memory goes at the tuning's point, scored as a save scores it: a folder it may not pick blocks. */
function pickAt(memory: Held, tuning: ReturnType<typeof tune>) {
  const pickable = new Set(tuning.folders.filter((f) => f.pickable).map((f) => f.folderId));
  const scored = memory.scored.map((row) => ({ ...row, blocks: !pickable.has(row.folderId) }));
  return decide(scored, tuning.floor as number, tuning.margin as number).pick;
}

describe('rvE3: a tuning on a sample dominated by one folder', () => {
  // The re-review's adapted rvE3: the original asserted floor null; the fix tunes a point that
  // routes none of company's memories, which is what the finding asked for.
  it("routes none of a mapped folder's memories to the wrong folder when it turns on", () => {
    const tuning = tune(sample());
    if (tuning.floor === null) return;
    const company = tuning.folders.find((f) => f.folderId === COMPANY);
    const eng = tuning.folders.find((f) => f.folderId === ENG);
    expect(company?.routedAway).toBe(0);
    expect(eng && eng.routedHere === eng.rightHere).toBe(true);
    expect(tuning.precision).toBeGreaterThanOrEqual(0.95);
  });

  it('does not turn similarity on while it sends every memory of a mapped folder to the wrong one', () => {
    const held = sample();
    const tuning = tune(held);
    // Before the fix: on at floor 0.85, precision 0.98, every company memory sent to engineering.
    // company has 20 held out a half, under the minimum: similarity never picks it, and a memory
    // that looks like it lands.
    expect(TUNE_MIN_FOLDER).toBeGreaterThan(20);
    expect(tuning.folders.find((folder) => folder.folderId === COMPANY)).toMatchObject({
      held: 40,
      pickable: false,
      routedHere: 0,
      routedAway: 0,
    });
    // On, at a point that routes engineering and none of company's memories: they land.
    expect(tuning.reason).toBeNull();
    for (const memory of held.filter((m) => m.folderId === COMPANY)) {
      expect(pickAt(memory, tuning)).toBeNull();
    }
    expect(tuning).toMatchObject({ routed: 980, precision: 1 });
  });

  it('stays off when a folder big enough to pick loses its memories to another, which the pooled bar hides', () => {
    // 60 company memories a half, as engineering-like as engineering's own: whatever routes
    // engineering routes them there. Pooled: 2,500 of 2,560 right, 0.977, over both bars.
    const held = [
      ...memories(2_500, ENG, { [ENG]: 0.9, [COMPANY]: 0.55, [SALES]: 0.5 }),
      ...memories(60, COMPANY, { [ENG]: 0.9, [COMPANY]: 0.55, [SALES]: 0.5 }),
    ];
    const tuning = tune(held);
    expect(tuning).toMatchObject({ floor: null, margin: null, reason: 'folder_below_target' });
    expect(tuning.precision).toBeCloseTo(2_500 / 2_560, 10);
    expect(tuning.folders.find((folder) => folder.folderId === COMPANY)).toMatchObject({
      pickable: true,
      routedHere: 0,
      routedAway: 60,
    });
  });

  it('holds the bar for each folder it routes into: a small folder is not filled with a big one’s strays', () => {
    // 3% of engineering looks more like the website folder than like engineering. Pooled, a floor
    // of 0.70 or under routes 2,560 with 2,485 right (0.971): the website folder then gets 75
    // engineering memories beside its own 60.
    const held = [
      ...memories(2_425, ENG, { [ENG]: 0.9, [WEBSITE]: 0.3 }),
      ...memories(75, ENG, { [ENG]: 0.5, [WEBSITE]: 0.7 }),
      ...memories(60, WEBSITE, { [ENG]: 0.3, [WEBSITE]: 0.9 }),
    ];
    const tuning = tune(held);
    expect(tuning.reason).toBeNull();
    expect(tuning.floor).toBeGreaterThan(0.7);
    expect(tuning.folders.find((folder) => folder.folderId === WEBSITE)).toMatchObject({
      pickable: true,
      routedHere: 60,
      rightHere: 60,
    });
    for (const memory of held.filter((m) => m.folderId === ENG)) {
      expect(pickAt(memory, tuning)).not.toBe(WEBSITE);
    }
  });
});
