import { expect, it, vi } from 'vitest';
import { BATCH_KINDS } from '../../src/loop/batch-kinds.ts';
import type { LoopState } from '../../src/loop/guard.ts';
import type { BatchItem, CallMeta, LoopDeps } from '../../src/types.ts';

// Hoisted with the mocks: a vi.mock factory runs before the file's own constants exist.
const { seen, record } = vi.hoisted(() => {
  const seen = [] as unknown[][];
  const record =
    (name: string, result: unknown = undefined) =>
    async (...args: unknown[]) => {
      seen.push([name, ...args.slice(1)]); // without deps
      return result;
    };
  return { seen, record };
});
vi.mock('../../src/loop/extract.ts', () => ({
  dueExtractions: record('dueExtractions', []),
  prepareExtraction: record('prepareExtraction', null),
  applyExtraction: record('applyExtraction'),
  failExtraction: record('failExtraction'),
}));

const deps = {} as LoopDeps;
const state = { workspaceId: 'w' } as LoopState;
const meta = {
  endpoint: 'fake',
  model: 'm',
  usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
  batch: true,
} as CallMeta;

it('has the two kinds, each with due, prepare, apply and fail', () => {
  expect(Object.keys(BATCH_KINDS).sort()).toEqual(['draft', 'extract']);
  for (const kind of Object.values(BATCH_KINDS)) {
    expect(Object.keys(kind).sort()).toEqual(['apply', 'due', 'fail', 'prepare']);
  }
});

it('hands an extract item to the extraction functions by its extraction id', async () => {
  seen.length = 0;
  const item: BatchItem = { customId: 'e1', kind: 'extract', extractionId: 'e1' };
  await BATCH_KINDS.extract.due(deps, state);
  await BATCH_KINDS.extract.prepare(deps, item);
  await BATCH_KINDS.extract.apply(deps, item, { items: [] }, meta);
  await BATCH_KINDS.extract.fail(deps, item, 'server');
  expect(seen).toEqual([
    ['dueExtractions', state],
    ['prepareExtraction', 'e1'],
    ['applyExtraction', 'e1', { items: [] }, meta],
    ['failExtraction', 'e1', 'server'],
  ]);
});

it('keeps the draft kind for an open batch, and drafts, writes and queues nothing for it', async () => {
  seen.length = 0;
  // Nothing here can write or queue: any use of the empty deps would throw.
  const item: BatchItem = { customId: 'd1', kind: 'draft' };
  expect(await BATCH_KINDS.draft.due(deps, state)).toEqual([]);
  expect(await BATCH_KINDS.draft.prepare(deps, item)).toBeNull();
  await BATCH_KINDS.draft.apply(deps, item, { change: true }, meta);
  await BATCH_KINDS.draft.fail(deps, item, 'wrong_shape');
  expect(seen).toEqual([]);
});

it('refuses an item that does not carry what its kind needs', async () => {
  await expect(
    BATCH_KINDS.extract.prepare(deps, { customId: 'x', kind: 'extract' }),
  ).rejects.toThrow('An extract batch item has no extraction id');
});
