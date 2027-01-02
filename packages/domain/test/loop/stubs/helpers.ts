import type { Tx } from '@onebrain/db';
import { expect } from 'vitest';
import type { LoopState } from '../../../src/loop/guard.ts';
import type { CallMeta, DraftJob, LoopDeps } from '../../../src/types.ts';

// No stub touches what it is given.
export const deps = {} as LoopDeps;
export const tx = {} as Tx;
export const state = { workspaceId: 'w' } as LoopState;
export const meta = {} as CallMeta;
export const draft = {
  workspaceId: 'w',
  kind: 'edit',
  nodeId: 'n',
  privateTo: null,
  memoryIds: [],
} as DraftJob;
export const notImplemented = expect.objectContaining({ code: 'not_implemented' });
