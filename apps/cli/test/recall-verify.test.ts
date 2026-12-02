// Task 194 (F22): verify: true reaches the agent in the recall text, as the brief marks it (D40).
import { performance } from 'node:perf_hooks';
import { beforeEach, describe, expect, it } from 'vitest';
import recall from '../src/commands/recall.ts';
import { clock } from '../src/fail-open.ts';
import { fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '3f1c2a9e-0000-4000-8000-000000000001';
const HITS = [
  {
    id: 'n1',
    kind: 'file',
    path: 'clients/acme/overview.md',
    snippet: 'Renewal is in March',
    status: 'accepted',
    source: null,
    score: 0.03,
    confidence: 0.75,
  },
  {
    id: ID,
    kind: 'memory',
    path: null,
    snippet: 'Acme moved its renewal to April',
    status: 'unreviewed',
    source: null,
    score: 0.02,
    confidence: 0.62,
    verify: true,
  },
];

// Each test's budget starts now, not at the start of the Vitest process.
beforeEach(() => {
  clock.startedAt = performance.now();
});

describe('onebrain recall', () => {
  it('marks a result the server asks to verify, and only that one', async () => {
    const { api } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data: HITS, vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    expect(await recall.run(['acme renew'], t.io)).toBe(0);
    expect(t.stdout()).toContain(
      `- memory ${ID} (verify, confidence 0.62): Acme moved its renewal to April`,
    );
    expect(t.stdout()).toContain(
      '- file clients/acme/overview.md (confidence 0.75): Renewal is in March',
    );
  });
});
