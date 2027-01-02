import { MEMORY_KINDS } from '@onebrain/db';
import { DomainError } from '../errors.ts';
import type { MemoryKind } from '../types.ts';

const KINDS: readonly string[] = MEMORY_KINDS;

/**
 * The kind a save stores (D13): null for none. Stored on the memory: the orphan rule of
 * delete_source reads no kind (236-stier-source-delete.sql, "no source left"), and task 18's merge
 * order tells a saved memory by its evidence, not by a null kind (interfaces 6.5).
 */
export function savedKind(kind: string | undefined): MemoryKind | null {
  if (kind === undefined) {
    return null;
  }
  if (!KINDS.includes(kind)) {
    throw new DomainError('invalid_request', `A memory kind is one of ${MEMORY_KINDS.join(', ')}`);
  }
  return kind as MemoryKind;
}
