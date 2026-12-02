import { describe, expect, it } from 'vitest';
import digest from '../src/commands/digest.ts';
import { fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const IMP = '3f1c2a9e-0000-4000-8000-000000000001';
const M1 = '3f1c2a9e-0000-4000-8000-000000000002';
const M2 = '3f1c2a9e-0000-4000-8000-000000000003';
const IMP2 = '3f1c2a9e-0000-4000-8000-000000000004';
const IMP3 = '3f1c2a9e-0000-4000-8000-000000000005';
const WEEK = {
  week: '2026-W47',
  from: '2026-11-16T00:00:00.000Z',
  to: '2026-11-23T00:00:00.000Z',
  applied: [
    {
      improvementId: IMP,
      path: 'clients/acme/pricing.md',
      title: 'Change the price',
      at: '2026-11-18T09:00:00.000Z',
      version: 2,
      undo: { path: 'clients/acme/pricing.md', version: 1 },
      revertedAt: null,
      revertReason: null,
    },
    {
      improvementId: IMP3,
      path: 'clients/acme/renewals.md',
      title: 'Create renewals.md',
      at: '2026-11-18T08:00:00.000Z',
      version: 1,
      undo: { path: 'clients/acme/renewals.md', delete: true },
      revertedAt: null,
      revertReason: null,
    },
  ],
  dropped: { total: 3, byReason: { unsupported: 2, writers: 1 }, items: [] },
  merges: { count: 3 },
  archives: { count: 4 },
  contradictions: [{ memoryId: M1, otherId: M2, confidence: 0.5 }],
  mostUsed: [{ kind: 'memory', id: M1, title: 'Acme renews in April.', uses: 9 }],
  accuracy: {
    sampled: 5,
    right: 4,
    wrong: 1,
    duplicate: 0,
    stale: 0,
    sensitive: 0,
    byConfidence: [
      { from: 0, to: 0.3, sampled: 1, right: 0 },
      { from: 0.3, to: 0.6, sampled: 0, right: 0 },
      { from: 0.6, to: 0.75, sampled: 0, right: 0 },
      { from: 0.75, to: 1, sampled: 4, right: 4 },
    ],
  },
  private: {
    applied: 1,
    dropped: 2,
    byReason: { unsupported: 1, moved: 1 },
    archived: 2,
    merges: 3,
    items: [
      {
        improvementId: IMP2,
        path: 'me/notes.md',
        title: 'Change my notes',
        at: '2026-11-19T09:00:00.000Z',
        version: 3,
        undo: { path: 'me/notes.md', version: 2 },
        revertedAt: null,
        revertReason: null,
      },
    ],
  },
};

describe('digest', () => {
  it('asks for the week and prints every part', async () => {
    const { api, calls } = fakeApi({ [`GET ${W}/digest`]: () => ({ body: WEEK }) });
    const t = testIo({ api });
    expect(await digest.run(['--week', '2026-W47'], t.io)).toBe(0);
    expect(calls[0]?.query.get('week')).toBe('2026-W47');
    expect(t.stdout()).toBe(
      [
        'Week 2026-W47 (2026-11-16 to 2026-11-22)',
        '',
        'Applied (2)',
        '  clients/acme/pricing.md  Change the price  version 2',
        '    undo: restore clients/acme/pricing.md to version 1',
        '  clients/acme/renewals.md  Create renewals.md  version 1',
        '    undo: delete clients/acme/renewals.md',
        'Dropped (3): unsupported 2, writers 1',
        'Merged 3, archived 4',
        'Contradictions kept at low confidence (1)',
        `  ${M1} contradicts ${M2}  confidence 0.50`,
        'Most used',
        '  memory  Acme renews in April.  9 uses',
        'Accuracy: 5 sampled, 4 right, 1 wrong, 0 duplicate, 0 stale, 0 sensitive',
        '  confidence 0 to 0.3: 0 of 1 right',
        '  confidence 0.75 to 1: 4 of 4 right',
        'Your private items: 1 applied, 2 dropped (unsupported 1, moved 1), 2 archived, 3 merged',
        '  me/notes.md  Change my notes  version 3',
        '    undo: restore me/notes.md to version 2',
        '',
      ].join('\n'),
    );
  });

  it('asks for the current week when none is given, and prints JSON with --json', async () => {
    const { api, calls } = fakeApi({ [`GET ${W}/digest`]: () => ({ body: WEEK }) });
    const t = testIo({ api });
    expect(await digest.run(['--json'], t.io)).toBe(0);
    expect(calls[0]?.query.has('week')).toBe(false);
    expect(JSON.parse(t.stdout())).toEqual(WEEK);
  });

  it('says so when a week is empty, and shows a reverted change', async () => {
    const quiet = {
      ...WEEK,
      applied: [
        {
          ...WEEK.applied[0],
          undo: null,
          revertedAt: '2026-11-19T10:00:00.000Z',
          revertReason: 'feedback',
        },
      ],
      dropped: { total: 0, byReason: {}, items: [] },
      contradictions: [],
      mostUsed: [],
      accuracy: null,
      private: undefined,
    };
    const { api } = fakeApi({ [`GET ${W}/digest`]: () => ({ body: quiet }) });
    const t = testIo({ api });
    expect(await digest.run([], t.io)).toBe(0);
    expect(t.stdout()).toContain('    reverted 2026-11-19 (feedback)\n');
    expect(t.stdout()).toContain('Dropped (0)\n');
    expect(t.stdout()).toContain('Accuracy: nothing sampled\n');
    expect(t.stdout()).not.toContain('Contradictions');
    expect(t.stdout()).not.toContain('Most used');
    expect(t.stdout()).not.toContain('private');
  });

  it('refuses a week that is not YYYY-Www, and a stray word', async () => {
    for (const args of [['--week', '2026-47'], ['--week', '2026-W54'], ['last']]) {
      const t = testIo();
      expect(await digest.run(args, t.io)).toBe(2);
      expect(t.stderr()).toContain('Usage: onebrain digest');
    }
  });
});
