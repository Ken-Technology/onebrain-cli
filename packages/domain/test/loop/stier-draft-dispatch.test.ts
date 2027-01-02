// A loop-propose job of kind fix or reverify goes to its own prepare and apply. Stays true after
// tasks 13 and 14 fill them: both files are replaced here.
import { expect, it, vi } from 'vitest';
import { applyDraft, failDraft, prepareDraft } from '../../src/loop/propose/draft.ts';
import type { CallMeta, DraftJob, LoopDeps } from '../../src/types.ts';

const calls = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../src/loop/propose/fix.ts', () => ({
  prepareFix: async (_deps: unknown, job: { kind: string }) => {
    calls.push(['prepareFix', job.kind]);
    return null;
  },
  applyFix: async (_deps: unknown, job: { kind: string }, answer: unknown) => {
    calls.push(['applyFix', job.kind, answer]);
  },
}));
vi.mock('../../src/loop/propose/reverify.ts', () => ({
  prepareReverify: async (_deps: unknown, job: { kind: string }) => {
    calls.push(['prepareReverify', job.kind]);
    return null;
  },
  applyReverify: async (_deps: unknown, job: { kind: string }, answer: unknown) => {
    calls.push(['applyReverify', job.kind, answer]);
  },
}));

const ID = '00000000-0000-4000-8000-000000000000';
const job = (kind: DraftJob['kind']): DraftJob => ({
  workspaceId: ID,
  kind,
  nodeId: ID,
  privateTo: null,
  memoryIds: [],
});
// No database and no settings: a job that reached the edit path would throw on them.
const deps = {} as LoopDeps;
const meta = {} as CallMeta;

it('sends a fix job to prepareFix and applyFix, also when its call failed for good', async () => {
  expect(await prepareDraft(deps, job('fix'))).toBeNull();
  await applyDraft(deps, job('fix'), { edits: [] }, meta);
  await failDraft(deps, job('fix'), 'wrong_shape');
  expect(calls).toEqual([
    ['prepareFix', 'fix'],
    ['applyFix', 'fix', { edits: [] }],
    ['applyFix', 'fix', null],
  ]);
});

it('sends a reverify job to prepareReverify and applyReverify', async () => {
  calls.length = 0;
  expect(await prepareDraft(deps, job('reverify'))).toBeNull();
  await applyDraft(deps, job('reverify'), { supported: true }, meta);
  await failDraft(deps, job('reverify'), 'wrong_shape');
  expect(calls).toEqual([
    ['prepareReverify', 'reverify'],
    ['applyReverify', 'reverify', { supported: true }],
    ['applyReverify', 'reverify', null],
  ]);
});
