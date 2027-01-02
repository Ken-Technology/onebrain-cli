// S-tier task 10: which new-file rows go on to the verifier, and which are the legacy gate's.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Gated } from '../../src/loop/gate-write.ts';
import { gateNewFile } from '../../src/loop/gates/new-file.ts';
import type { LoopDeps } from '../../src/types.ts';

const legacy = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../src/loop/gates/legacy.ts', () => ({
  gateLegacy: vi.fn(async (_deps: LoopDeps, _ws: string, loaded: Gated) => {
    legacy.calls.push(loaded.improvementId);
    return 'skipped';
  }),
}));
afterEach(() => {
  legacy.calls.length = 0;
});

const row = (over: Partial<Gated>): Gated =>
  ({
    improvementId: 'i',
    status: 'deferred',
    origin: 'new_file',
    byLoop: true,
    baseVersion: 0,
    newBody: '# Acme\n\nA kickoff call happens in week one.\n',
    edits: [],
    memories: [{ id: 'm1', text: 'kickoff in week one', tier: 1, quotes: [] }],
    ...over,
  }) as Gated;

describe('gateNewFile', () => {
  it("sends the loop's deferred new file on to the verifier", async () => {
    expect(await gateNewFile({} as LoopDeps, 'w', row({}))).toBe('continue');
    expect(legacy.calls).toEqual([]);
  });

  it("leaves a pending row and another's row to the legacy gate", async () => {
    expect(
      await gateNewFile({} as LoopDeps, 'w', row({ improvementId: 'p', status: 'pending' })),
    ).toBe('skipped');
    expect(
      await gateNewFile(
        {} as LoopDeps,
        'w',
        row({ improvementId: 'a', byLoop: false, origin: null }),
      ),
    ).toBe('skipped');
    expect(legacy.calls).toEqual(['p', 'a']);
  });

  it('gives a row with no stored edit one insert of its whole text, on either path', async () => {
    for (const over of [{}, { status: 'pending' as const }]) {
      const loaded = row(over);
      await gateNewFile({} as LoopDeps, 'w', loaded);
      expect(loaded.edits).toEqual([
        {
          op: 'insert',
          afterHeading: '',
          text: '# Acme\n\nA kickoff call happens in week one.\n',
          memories: ['m1'],
        },
      ]);
    }
    const stored = row({ edits: [{ op: 'insert', afterHeading: '', text: 'x', memories: [] }] });
    await gateNewFile({} as LoopDeps, 'w', stored);
    expect(stored.edits).toEqual([{ op: 'insert', afterHeading: '', text: 'x', memories: [] }]);
  });
});
