import type { Tx } from '@onebrain/db';
import type { Memory } from '../types.ts';
import { confidenceOf } from './confidence.ts';
import { loadFactors, newMemoryFactors } from './factors.ts';

/**
 * Sets `confidence` (D5) on each memory, computed now from its stored factors by confidenceOf,
 * the function search ranks by. One loadFactors statement for the whole batch, none for an empty
 * one. Runs in the caller's transaction: a memory it cannot see keeps no confidence.
 */
export async function attachConfidence(tx: Tx, memories: Memory[], now: Date): Promise<void> {
  if (memories.length === 0) return;
  const factors = await loadFactors(
    tx,
    memories.map((memory) => ({ kind: 'memory' as const, id: memory.id })),
  );
  for (const memory of memories) {
    const found = factors.get(`memory:${memory.id}`);
    if (found) memory.confidence = confidenceOf(found, now).value;
  }
}

/**
 * attachConfidence for the memory a save has just inserted and built its answer from
 * (writtenMemory), with no statement: read back, its factors cost the caller's readable set again.
 */
export function attachNewConfidence(memory: Memory, now: Date): void {
  const factors = newMemoryFactors({
    sourceTier: memory.sourceTier ?? null,
    verifyState: memory.verification ?? null,
    createdAt: memory.createdAt,
  });
  memory.confidence = confidenceOf(factors, now).value;
}
