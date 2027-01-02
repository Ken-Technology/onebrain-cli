import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import admin from '../src/commands/admin.ts';
import { fakeApi, testIo } from './helpers.ts';

const ROUTE = '/v1/workspaces/kenso/folder-map';

const tuning = (over: Record<string, unknown> = {}) => ({
  on: false,
  passed: false,
  floor: null,
  margin: null,
  precision: null,
  coverage: null,
  sample: 0,
  routed: 0,
  reason: 'not_tuned',
  tunedAt: null,
  folders: [],
  ...over,
});
const map = (over: Record<string, unknown> = {}) => ({
  mapped: true,
  landing: 'notes',
  similarity: true,
  entries: [
    {
      folder: 'engineering',
      description: 'The Acme platform',
      repos: ['acme-backend', 'acme-frontend'],
      similarity: true,
    },
    { folder: 'product/roadmap', description: 'What comes next', repos: [], similarity: false },
  ],
  tuning: tuning(),
  profilesAt: null,
  updatedAt: '2026-12-09T10:00:00.000Z',
  ...over,
});
const temp = (name: string, content: string) => {
  const file = join(mkdtempSync(join(tmpdir(), 'onebrain-map-')), name);
  writeFileSync(file, content);
  return file;
};

describe('onebrain admin folder-map show', () => {
  it('prints the landing folder, why similarity is off, and the folders', async () => {
    const { api } = fakeApi({ [`GET ${ROUTE}`]: () => ({ body: map() }) });
    const t = testIo({ api });
    expect(await admin.run(['folder-map', 'show'], t.io)).toBe(0);
    expect(t.stdout()).toBe(
      [
        'Landing folder: notes',
        'Similarity routing: off until a tuning passes',
        'Last tuning: pending (not_tuned: not run yet).',
        'Tuned: never. Profiles refreshed: never.',
        '',
        'FOLDER           SIMILARITY  REPOS                       WHAT GOES THERE',
        'engineering      yes         acme-backend,acme-frontend  The Acme platform',
        'product/roadmap  no          -                           What comes next',
        '',
      ].join('\n'),
    );
  });

  it('prints what the tuning found: on with its numbers, or off with the reason and the numbers', async () => {
    const on = tuning({
      on: true,
      passed: true,
      floor: 0.62,
      margin: 0.05,
      precision: 0.962,
      coverage: 0.4,
      sample: 800,
      routed: 160,
      reason: null,
      tunedAt: '2026-12-09T12:00:00.000Z',
      folders: [
        {
          folder: 'engineering',
          held: 300,
          pickable: true,
          routedHere: 150,
          rightHere: 145,
          routedAway: 3,
        },
        {
          folder: 'research',
          held: 40,
          pickable: false,
          routedHere: 0,
          rightHere: 0,
          routedAway: 0,
        },
      ],
    });
    const first = fakeApi({
      [`GET ${ROUTE}`]: () => ({
        body: map({ tuning: on, profilesAt: '2026-12-09T12:00:00.000Z' }),
      }),
    });
    const a = testIo({ api: first.api });
    expect(await admin.run(['folder-map', 'show'], a.io)).toBe(0);
    expect(a.stdout()).toContain(
      [
        'Similarity routing: on',
        'Last tuning: passed, floor 0.62, margin 0.05.',
        // Not "160 of 400": coverage is of the measuring half.
        'Measured on 400 of 800 held-out memories (the other half picked the floor and the margin): routed 160 (40.0%), 96.2% of them to the folder they are filed in.',
        '',
      ].join('\n'),
    );
    expect(a.stdout()).toContain(
      [
        'By folder, on the measuring half:',
        'FOLDER       HELD OUT  MAY BE PICKED  ROUTED HERE  RIGHT  ROUTED AWAY',
        'engineering  300       yes            150          145    3',
        'research     40        no (too few)   0            0      0',
        '',
      ].join('\n'),
    );
    expect(a.stdout()).toContain(
      'Tuned: 2026-12-09T12:00:00.000Z. Profiles refreshed: 2026-12-09T12:00:00.000Z.\n',
    );

    const low = tuning({
      precision: 0.9,
      coverage: 0.5,
      sample: 800,
      routed: 200,
      reason: 'precision_below_target',
    });
    const second = fakeApi({ [`GET ${ROUTE}`]: () => ({ body: map({ tuning: low }) }) });
    const b = testIo({ api: second.api });
    expect(await admin.run(['folder-map', 'show'], b.io)).toBe(0);
    expect(b.stdout()).toContain(
      [
        'Similarity routing: off until a tuning passes',
        'Last tuning: did not pass (precision_below_target: no floor and margin reaches 97% on one half and 95% on the other).',
        'Measured on 400 of 800 held-out memories (the other half picked the floor and the margin): routed 200 (50.0%), 90.0% of them to the folder they are filed in.',
        '',
      ].join('\n'),
    );

    // Switched off: whether the tuning passed reads apart from too few memories to tune on.
    const passedOff = tuning({ ...on, on: false });
    const third = fakeApi({
      [`GET ${ROUTE}`]: () => ({ body: map({ similarity: false, tuning: passedOff }) }),
    });
    const c = testIo({ api: third.api });
    expect(await admin.run(['folder-map', 'show'], c.io)).toBe(0);
    expect(c.stdout()).toContain(
      'Similarity routing: off (switched off)\nLast tuning: passed, floor 0.62, margin 0.05.\n',
    );
    const small = tuning({ sample: 12, routed: 0, reason: 'sample_too_small' });
    const fourth = fakeApi({
      [`GET ${ROUTE}`]: () => ({ body: map({ similarity: false, tuning: small }) }),
    });
    const d = testIo({ api: fourth.api });
    expect(await admin.run(['folder-map', 'show'], d.io)).toBe(0);
    expect(d.stdout()).toContain(
      'Similarity routing: off (switched off)\nLast tuning: did not pass (sample_too_small: too few filed memories: 1,000 held out needed).\nMeasured on 6 of 12 held-out memories',
    );
    // An erasure cleared the profiles: pending, with the numbers from before it.
    const erased = tuning({ ...low, reason: 'erased' });
    const sixth = fakeApi({ [`GET ${ROUTE}`]: () => ({ body: map({ tuning: erased }) }) });
    const f = testIo({ api: sixth.api });
    expect(await admin.run(['folder-map', 'show'], f.io)).toBe(0);
    expect(f.stdout()).toContain(
      [
        'Last tuning: pending (erased: an erasure changed the profiles since; the next run tunes again).',
        'Before the erasure: measured on 400 of 800 held-out memories',
      ].join('\n'),
    );
    // A member reads whether it passed, with no numbers and no reason.
    const brief = tuning({
      on: false,
      passed: false,
      reason: null,
      tunedAt: '2026-12-09T12:00:00.000Z',
    });
    const fifth = fakeApi({ [`GET ${ROUTE}`]: () => ({ body: map({ tuning: brief }) }) });
    const e = testIo({ api: fifth.api });
    expect(await admin.run(['folder-map', 'show'], e.io)).toBe(0);
    expect(e.stdout()).toContain('Last tuning: did not pass.\nTuned: 2026-12-09T12:00:00.000Z.');
  });

  it("prints no folder's numbers from a tuning that is pending, as Settings shows none", async () => {
    // GET folder-map keeps the last tuning's per-folder lines after a save of the map or an
    // erasure, `pickable` as it was: similarity routes nothing until the next tuning.
    const old = {
      on: false,
      passed: false,
      precision: 0.962,
      coverage: 0.4,
      sample: 800,
      routed: 160,
      tunedAt: '2026-12-09T12:00:00.000Z',
      folders: [
        {
          folder: 'engineering',
          held: 300,
          pickable: true,
          routedHere: 150,
          rightHere: 145,
          routedAway: 3,
        },
      ],
    };
    for (const reason of ['erased', 'map_changed', 'not_tuned']) {
      const { api } = fakeApi({
        [`GET ${ROUTE}`]: () => ({ body: map({ tuning: tuning({ ...old, reason }) }) }),
      });
      const t = testIo({ api });
      expect(await admin.run(['folder-map', 'show'], t.io)).toBe(0);
      expect(t.stdout()).toContain(`Last tuning: pending (${reason}:`);
      expect(t.stdout()).not.toContain('By folder, on the measuring half:');
      expect(t.stdout()).not.toContain('MAY BE PICKED');
    }
  });

  it('says so when the workspace has no map, and prints the answer as it is with --json', async () => {
    const none = map({ mapped: false, landing: null, entries: [], updatedAt: null });
    const { api } = fakeApi({ [`GET ${ROUTE}`]: () => ({ body: none }) });
    const t = testIo({ api });
    expect(await admin.run(['folder-map', 'show'], t.io)).toBe(0);
    expect(t.stdout()).toBe('This workspace has no folder map: nothing is routed.\n');
    const j = testIo({ api });
    expect(await admin.run(['folder-map', 'show', '--json'], j.io)).toBe(0);
    expect(JSON.parse(j.stdout())).toEqual(none);
  });
});

describe('onebrain admin folder-map load', () => {
  it('replaces the map with the file', async () => {
    const body = {
      landing: 'inbox',
      entries: [{ folder: 'engineering', description: 'Code', repos: ['acme-backend'] }],
    };
    const { api, calls } = fakeApi({
      [`PUT ${ROUTE}`]: (call) => ({ body: map(call.body as Record<string, unknown>) }),
    });
    const t = testIo({ api });
    expect(
      await admin.run(['folder-map', 'load', temp('map.json', JSON.stringify(body))], t.io),
    ).toBe(0);
    expect(calls.map((call) => [call.method, call.body])).toEqual([
      [
        'PUT',
        {
          landing: 'inbox',
          entries: [
            {
              folder: 'engineering',
              description: 'Code',
              repos: ['acme-backend'],
              similarity: true,
            },
          ],
        },
      ],
    ]);
    expect(t.stdout()).toBe(
      'Loaded the folder map of kenso: 1 folders, landing folder inbox. Similarity routing is off until the worker has tuned the map as it is now: onebrain admin folder-map show.\n',
    );
    // A file that switches similarity off is not told it waits for a tuning.
    const off = testIo({ api });
    const file = temp('off.json', JSON.stringify({ ...body, similarity: false }));
    expect(await admin.run(['folder-map', 'load', file], off.io)).toBe(0);
    expect(off.stdout()).toContain(
      'Similarity routing is switched off: set "similarity": true and load it again once onebrain admin folder-map show says the last tuning passed.',
    );
  });

  it('exits 2 for a file it cannot use, naming it, and sends nothing', async () => {
    const { api, calls } = fakeApi({ [`PUT ${ROUTE}`]: () => ({ body: map() }) });
    for (const [content, said] of [
      ['not json', 'it cannot be read as JSON'],
      ['[]', 'it is not a JSON object'],
      ['{"entries": []}', '"landing" names the landing folder'],
      ['{"landing": "a", "similarity": "yes", "entries": []}', '"similarity" is true or false'],
      ['{"landing": "a"}', '"entries" is a list of folders'],
      ['{"landing": "a", "entries": [7]}', 'entry 1 is not an object'],
      ['{"landing": "a", "entries": [{"description": "x"}]}', 'entry 1 has no "folder"'],
      ['{"landing": "a", "entries": [{"folder": "f"}]}', 'f has no "description"'],
      [
        '{"landing": "a", "entries": [{"folder": "f", "description": "x", "repos": "r"}]}',
        'f: "repos" is a list of repository names',
      ],
      [
        '{"landing": "a", "entries": [{"folder": "f", "description": "x", "similarity": 1}]}',
        'f: "similarity" is true or false',
      ],
    ] as const) {
      const t = testIo({ api });
      const file = temp('map.json', content);
      expect(await admin.run(['folder-map', 'load', file], t.io), content).toBe(2);
      expect(t.stderr(), content).toBe(`error: ${file}: ${said}.\n`);
    }
    const t = testIo({ api });
    expect(await admin.run(['folder-map', 'load', '/no/such/map.json'], t.io)).toBe(2);
    expect(t.stderr()).toBe('error: Cannot read /no/such/map.json.\n');
    expect(calls).toHaveLength(0);
  });

  it('prints usage for an unknown action or a missing file', async () => {
    const t = testIo();
    expect(await admin.run(['folder-map'], t.io)).toBe(2);
    expect(await admin.run(['folder-map', 'load'], t.io)).toBe(2);
    expect(await admin.run(['folder-map', 'nope'], t.io)).toBe(2);
    expect(t.stderr()).toContain('Usage: onebrain admin folder-map show');
  });
});

describe('onebrain admin folder-map refresh', () => {
  it('queues the run, or says one already waits or runs', async () => {
    const { api, calls } = fakeApi({
      [`POST ${ROUTE}/refresh`]: () => ({ status: 202, body: { queued: true } }),
    });
    const t = testIo({ api });
    expect(await admin.run(['folder-map', 'refresh'], t.io)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(t.stdout()).toContain('Queued');
    const busy = fakeApi({
      [`POST ${ROUTE}/refresh`]: () => ({ status: 202, body: { queued: false } }),
    });
    const b = testIo({ api: busy.api });
    expect(await admin.run(['folder-map', 'refresh'], b.io)).toBe(0);
    expect(b.stdout()).toBe(
      'A run already waits or runs: nothing more was queued. onebrain admin folder-map show prints what it finds.\n',
    );
  });
});

describe('onebrain admin folder-map stats', () => {
  const stats = {
    since: '2026-12-01T00:00:00.000Z',
    routes: [
      { route: 'repo', why: null, folder: 'engineering', memories: 1200 },
      { route: 'stayed', why: 'no_write', folder: 'sessions', memories: 14 },
      { route: 'landing', why: null, folder: null, memories: 2 },
    ],
  };

  it('counts the memories by route, why and folder since a time', async () => {
    const { api, calls } = fakeApi({ [`GET ${ROUTE}/stats`]: () => ({ body: stats }) });
    const t = testIo({ api });
    expect(await admin.run(['folder-map', 'stats', '--since', '2026-12-01T00:00:00Z'], t.io)).toBe(
      0,
    );
    expect(calls.map((call) => Object.fromEntries(call.query))).toEqual([
      { since: '2026-12-01T00:00:00.000Z' },
    ]);
    expect(t.stdout()).toBe(
      [
        'Since 2026-12-01T00:00:00.000Z: 1,216 new memories the router took.',
        '',
        'ROUTE    WHY       FOLDER       MEMORIES',
        'repo     -         engineering  1,200',
        'stayed   no_write  sessions     14',
        'landing  -         (deleted)    2',
        '',
      ].join('\n'),
    );
    const j = testIo({ api });
    expect(await admin.run(['folder-map', 'stats', '--json'], j.io)).toBe(0);
    expect(JSON.parse(j.stdout())).toEqual(stats);
    expect(Object.fromEntries(calls[1]?.query ?? [])).toEqual({});
  });

  it('takes a number of days, and refuses a --since it cannot read before any call', async () => {
    const { api, calls } = fakeApi({ [`GET ${ROUTE}/stats`]: () => ({ body: stats }) });
    expect(await admin.run(['folder-map', 'stats', '--since', '7d'], testIo({ api }).io)).toBe(0);
    const since = Date.parse(String(calls[0]?.query.get('since')));
    expect(Math.abs(Date.now() - 7 * 24 * 60 * 60 * 1000 - since)).toBeLessThan(60_000);
    const bad = testIo({ api });
    expect(await admin.run(['folder-map', 'stats', '--since', 'last tuesday'], bad.io)).toBe(2);
    expect(bad.stderr()).toContain('--since is an ISO date or time');
    expect(calls).toHaveLength(1);
  });
});
