import { describe, expect, it } from 'vitest';
import { decide } from '../../src/folder-map/decide.ts';
import {
  type Held,
  TUNE_HELD_OUT,
  TUNE_MIN_ROUTED,
  TUNE_MIN_SAMPLE,
  TUNE_PICK_PRECISION,
  TUNE_PRECISION,
  tune,
} from '../../src/folder-map/tune.ts';

const ENGINEERING = '00000000-0000-4000-8000-000000000001';
const SALES = '00000000-0000-4000-8000-000000000002';
const FINANCE = '00000000-0000-4000-8000-000000000003';
const OFF_MAP = '00000000-0000-4000-8000-000000000004'; // a folder with no entry, so no score

type Scores = { engineering: number; sales: number; finance?: number };

/** A held-out memory filed in `folderId`, in `half`, with its score for engineering, sales and finance. */
function held(folderId: string, scores: Scores, half: 0 | 1): Held {
  return {
    folderId,
    sensitive: folderId === FINANCE,
    half,
    scored: [
      { folderId: ENGINEERING, score: scores.engineering, blocks: false },
      { folderId: SALES, score: scores.sales, blocks: false },
      ...(scores.finance === undefined
        ? []
        : [{ folderId: FINANCE, score: scores.finance, blocks: true }]),
    ],
  };
}
const many = (n: number, folderId: string, scores: Scores, half: 0 | 1): Held[] =>
  Array.from({ length: n }, () => held(folderId, scores, half));
/** `n` of them in each half. */
const both = (n: number, folderId: string, scores: Scores): Held[] => [
  ...many(n, folderId, scores, 0),
  ...many(n, folderId, scores, 1),
];
/** Memories each folder's profile tells apart, `n` of each folder in each half. */
const clean = (n: number) => [
  ...both(n, ENGINEERING, { engineering: 0.9, sales: 0.2 }),
  ...both(n, SALES, { engineering: 0.2, sales: 0.9 }),
];

/** What a floor and a margin do to some held-out memories, replayed with the save's rule. */
function replay(sample: Held[], floor: number, margin: number) {
  let routed = 0;
  let right = 0;
  for (const memory of sample) {
    const { pick } = decide(memory.scored, floor, margin);
    if (pick === null) continue;
    routed += 1;
    if (pick === memory.folderId) right += 1;
  }
  return { routed, right };
}

describe('tune', () => {
  it('names its numbers: the newest 4,000 held out read, 1,000 needed, 200 routed in each half, 0.97 to pick and 0.95 to use', () => {
    expect(TUNE_HELD_OUT).toBe(4_000);
    expect(TUNE_MIN_SAMPLE).toBe(1_000);
    expect(TUNE_MIN_ROUTED).toBe(200);
    expect(TUNE_PICK_PRECISION).toBe(0.97);
    expect(TUNE_PRECISION).toBe(0.95);
  });

  it('stays off under the minimum sample, however clean the scores', () => {
    const sample = [...clean(250)].slice(1);
    expect(sample).toHaveLength(999);
    expect(tune(sample)).toEqual({
      floor: null,
      margin: null,
      precision: null,
      coverage: null,
      sample: 999,
      routed: 0,
      reason: 'sample_too_small',
      folders: [
        {
          folderId: ENGINEERING,
          held: 499,
          pickable: true,
          routedHere: 0,
          rightHere: 0,
          routedAway: 0,
        },
        { folderId: SALES, held: 500, pickable: true, routedHere: 0, rightHere: 0, routedAway: 0 },
      ],
    });
    expect(tune([])).toMatchObject({ floor: null, sample: 0, reason: 'sample_too_small' });
  });

  it('stays off when every held-out memory is of one folder', () => {
    const sample = both(600, ENGINEERING, { engineering: 0.9, sales: 0.2 });
    expect(tune(sample)).toMatchObject({ floor: null, margin: null, reason: 'one_folder' });
  });

  it('turns on for folders it can tell apart, with the precision and coverage of the measuring half', () => {
    const sample = [
      ...clean(300),
      // Memories that sit between the two: any point that routes them is wrong half the time.
      ...both(50, ENGINEERING, { engineering: 0.52, sales: 0.5 }),
      ...both(50, SALES, { engineering: 0.52, sales: 0.5 }),
    ];
    const found = tune(sample);
    expect(found.reason).toBeNull();
    expect(found.sample).toBe(1_400);
    // Of the measuring half's 700 it routes the 600 it can tell apart, and lands the rest.
    expect(found.routed).toBe(600);
    expect(found.precision).toBe(1);
    expect(found.coverage).toBeCloseTo(600 / 700, 10);
    const measuring = sample.filter((memory) => memory.half === 1);
    expect(replay(measuring, found.floor as number, found.margin as number)).toEqual({
      routed: 600,
      right: 600,
    });
  });

  it('picks on one half and measures on the other, which had no say', () => {
    // At a floor of 0.6 or under, the picking half routes 1,218 with 1,200 right, and engineering
    // gets 600 of its own in 618 (0.971), the bar to pick, overall and for each folder. It routes
    // the most there, so that is the pick.
    const picking = [
      ...many(600, ENGINEERING, { engineering: 0.9, sales: 0.2 }, 0),
      ...many(600, SALES, { engineering: 0.2, sales: 0.9 }, 0),
      ...many(18, SALES, { engineering: 0.6, sales: 0.2 }, 0),
    ];
    const measuringLike = (wrong: number) => [
      ...many(600, ENGINEERING, { engineering: 0.9, sales: 0.2 }, 1),
      ...many(600, SALES, { engineering: 0.2, sales: 0.9 }, 1),
      ...many(wrong, SALES, { engineering: 0.6, sales: 0.2 }, 1),
    ];
    // The measuring half looks the same: the pick holds there, and its numbers are recorded.
    const holds = tune([...picking, ...measuringLike(18)]);
    expect(holds).toMatchObject({ reason: null, routed: 1_218 });
    expect(holds.floor).toBeLessThanOrEqual(0.6);
    expect(holds.precision).toBeCloseTo(1_200 / 1_218, 10);
    // It does not: 120 of them wrong there. Fitted to the picking half, the pair is off.
    const fails = tune([...picking, ...measuringLike(120)]);
    expect(fails).toMatchObject({
      floor: null,
      margin: null,
      reason: 'precision_below_target',
      sample: 1_218 + 1_320,
      routed: 1_320,
    });
    expect(fails.precision).toBeCloseTo(1_200 / 1_320, 10);
    // 60 wrong: 0.952 overall, over 0.95, but engineering gets 600 of its own in 660.
    expect(tune([...picking, ...measuringLike(60)])).toMatchObject({
      floor: null,
      reason: 'folder_below_target',
      routed: 1_260,
    });
  });

  it('needs 0.97 to pick, not 0.95: it takes a stricter point that routes fewer', () => {
    // 25 wrong of 625 at a low floor is 0.96: over 0.95 and under the bar to pick.
    const sample = [...clean(300), ...both(25, SALES, { engineering: 0.6, sales: 0.2 })];
    const found = tune(sample);
    expect(found.reason).toBeNull();
    expect(found.floor).toBeGreaterThan(0.6);
    expect(found).toMatchObject({ routed: 600, precision: 1 });
  });

  it('stays off when no point that routes 200 reaches the bar, and says how far it got', () => {
    const sample = [
      ...both(360, ENGINEERING, { engineering: 0.8, sales: 0.2 }),
      ...both(240, SALES, { engineering: 0.8, sales: 0.2 }),
    ];
    expect(tune(sample)).toMatchObject({
      floor: null,
      margin: null,
      reason: 'precision_below_target',
      sample: 1_200,
      routed: 600,
      precision: 0.6,
      coverage: 1,
    });
  });

  it('stays off when the precise points route fewer than 200 of a half', () => {
    const sample = [
      ...clean(90),
      // The rest score under every floor tried.
      ...both(300, ENGINEERING, { engineering: 0.1, sales: 0.1 }),
      ...both(300, SALES, { engineering: 0.1, sales: 0.1 }),
    ];
    expect(tune(sample)).toMatchObject({
      floor: null,
      reason: 'too_few_routed',
      sample: 1_560,
      routed: 0,
      precision: null,
    });
  });

  it('stays off when the pick routes fewer than 200 of the measuring half', () => {
    const sample = [
      ...many(300, ENGINEERING, { engineering: 0.9, sales: 0.2 }, 0),
      ...many(300, SALES, { engineering: 0.2, sales: 0.9 }, 0),
      ...many(75, ENGINEERING, { engineering: 0.9, sales: 0.2 }, 1),
      ...many(75, SALES, { engineering: 0.2, sales: 0.9 }, 1),
      ...many(400, SALES, { engineering: 0.1, sales: 0.1 }, 1),
    ];
    expect(tune(sample)).toMatchObject({
      floor: null,
      reason: 'too_few_routed',
      sample: 1_150,
      routed: 150,
      precision: 1,
    });
  });

  it('counts a memory filed off the map as wrong whenever it is routed', () => {
    // Filed in a folder the map does not hold: any pick is wrong, as it would be for a save.
    const sample = [...clean(300), ...both(6, OFF_MAP, { engineering: 0.9, sales: 0.2 })];
    const found = tune(sample);
    expect(found).toMatchObject({ reason: null, routed: 606 });
    expect(found.precision).toBeCloseTo(600 / 606, 10);
    // 15 of them: 0.976 overall, but engineering would get 300 of its own in 315, under 0.97.
    const strays = tune([...clean(300), ...both(15, OFF_MAP, { engineering: 0.9, sales: 0.2 })]);
    expect(strays).toMatchObject({ floor: null, reason: 'folder_below_target', routed: 615 });
    expect(strays.folders.find((folder) => folder.folderId === ENGINEERING)).toMatchObject({
      routedHere: 315,
      rightHere: 300,
    });
  });

  it('never picks a point that routes a memory filed in a similarity-off folder', () => {
    const fenced = [
      ...both(300, ENGINEERING, { engineering: 0.8, sales: 0.2, finance: 0.3 }),
      ...both(300, SALES, { engineering: 0.2, sales: 0.8, finance: 0.3 }),
    ];
    // Finance memories that look like engineering by 0.15 more than like finance: a margin under
    // that would route them to engineering.
    const leaky = both(5, FINANCE, { engineering: 0.8, sales: 0.2, finance: 0.65 });
    const found = tune([...fenced, ...leaky]);
    expect(found.reason).toBeNull();
    expect(found.margin).toBeGreaterThanOrEqual(0.15);
    expect(found.routed).toBe(600);
    for (const memory of leaky) {
      expect(decide(memory.scored, found.floor as number, found.margin as number).pick).toBeNull();
    }
    // When no margin tried keeps them out, the step stays off: 10 wrong in 1,210 would pass.
    const stuck = both(5, FINANCE, { engineering: 0.8, sales: 0.2, finance: 0.3 });
    expect(tune([...fenced, ...stuck])).toMatchObject({
      floor: null,
      reason: 'restricted_routed',
    });
    // Nor when only the measuring half routes one.
    const late = many(1, FINANCE, { engineering: 0.8, sales: 0.2, finance: 0.3 }, 1);
    expect(tune([...fenced, ...late])).toMatchObject({
      floor: null,
      reason: 'restricted_routed',
      routed: 601,
    });
  });
});
