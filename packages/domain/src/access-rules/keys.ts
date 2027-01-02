import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { withFieldDecrypter } from '../crypto/fields.ts';
import type { Ctx } from '../types.ts';
import type { RuleForModel, RuleVerdict } from './types.ts';

/** A rule's sentence is sealed under this name (docs/encryption.md). */
export const SENTENCE_COLUMN = 'access_rules.sentence_enc';

/** The key nobody holds: a memory that came from nobody known shows to no person. */
export const NOBODY = '00000000-0000-0000-0000-000000000000';

/** The workspace's active rules, oldest first, read and decrypted as the loop. The model sees them by number, from 1. */
export async function activeRules(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
): Promise<RuleForModel[]> {
  const rows = await tx.execute<{ id: string; version: number; sentence_enc: Uint8Array }>(sql`
    select id, version, sentence_enc from access_rules
     where workspace_id = ${workspaceId} and state = 'active'
     order by created_at, id`);
  if (rows.length === 0) return [];
  return withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
    rows.map((row) => ({
      id: row.id,
      version: row.version,
      sentence: decrypt(SENTENCE_COLUMN, row.id, row.sentence_enc),
    })),
  );
}

/**
 * A new memory's keys: the rules, or the person when unsure, or none. Unsure from nobody known is NOBODY,
 * never empty, which would show it to all.
 */
export function keysOf(verdict: RuleVerdict, personId: string | null): string[] {
  return verdict.unsure ? [personId ?? NOBODY] : [...new Set(verdict.ruleIds)];
}

/**
 * Whom a memory came from (memory_access_person): key owner, else the access row's person, else source, else
 * writer; or null. An unsure memory goes to them, so ask before computing its dedupe key.
 */
export async function memoryPerson(tx: Tx, memoryId: string): Promise<string | null> {
  const [row] = await tx.execute<{ person: string | null }>(
    sql`select memory_access_person(${memoryId}::uuid) as person`,
  );
  return row?.person ?? null;
}

/**
 * Writes one memory's decision as the loop: keys, dedupe key, access row (set_memory_access). False for a
 * private place or an overruled memory the verdict changes nothing on. Leave its overruled_rules out of the
 * model's question: unsure would close it to all but its person, under a later rule.
 *
 * `dedupeKey` is for keysOf(verdict, personId). An overruled memory keeps its rules, plus new clear ones, or
 * the person when unsure. When unsure the database picks the person, so a `personId` that is not
 * memoryPerson's throws.
 */
export async function decideMemoryAccess(
  tx: Tx,
  input: { memoryId: string; verdict: RuleVerdict; personId: string | null; dedupeKey: string },
): Promise<boolean> {
  const { memoryId, verdict, personId, dedupeKey } = input;
  const rules = verdict.unsure ? [] : keysOf(verdict, personId);
  const [decided] = await tx.execute<{ wrote: boolean }>(sql`
    select set_memory_access(${memoryId}::uuid, ${verdict.unsure ? 'unsure' : 'ruled'},
                             ${`{${rules.join(',')}}`}::uuid[], ${dedupeKey}) as wrote`);
  const wrote = decided?.wrote === true;
  // The person's key is on the memory now, so this is whom the decision went to.
  if (wrote && verdict.unsure && (await memoryPerson(tx, memoryId)) !== personId) {
    throw new Error('decideMemoryAccess: the memory came from someone else');
  }
  return wrote;
}
