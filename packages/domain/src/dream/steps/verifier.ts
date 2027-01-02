import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../../crypto/index.ts';
import type { VerifyInput } from '../../loop/prompts/verify.ts';
import type { LoopDeps } from '../../types.ts';
import type { Verdict } from '../../verify/call.ts';
import type { DreamRun } from '../steps.ts';

/**
 * What the verifier reads before a dream step retires a memory (S-tier D8, F10): `claim`, the
 * statement that stays, against the evidence quotes of each of `memories` in turn. A memory with
 * no evidence row stands as its own quote (a saved memory: its words are its source). Each memory
 * is given with its text, decrypted by the caller.
 */
export async function verifierInput(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  claim: string,
  memories: { id: string; text: string }[],
): Promise<{ input: VerifyInput; chars: number }> {
  const quotes: string[] = [];
  for (const memory of memories) {
    const evidence = await tx.execute<{ id: string; quote_enc: Buffer }>(sql`
      select id, quote_enc from memory_evidence
      where workspace_id = ${run.workspaceId} and memory_id = ${memory.id}
      order by created_at, id`);
    for (const quote of evidence) {
      quotes.push(
        await decryptField(
          tx,
          deps,
          run.workspaceId,
          'memory_evidence.quote_enc',
          quote.id,
          quote.quote_enc,
        ),
      );
    }
    if (evidence.length === 0) quotes.push(memory.text);
  }
  const [folder] = run.folderNodeId
    ? await tx.execute<{ path: string }>(sql`
        select path from nodes where workspace_id = ${run.workspaceId} and id = ${run.folderNodeId}`)
    : [];
  return {
    input: {
      subject: 'memory',
      path: folder?.path ?? null,
      claims: [{ claim, quotes }],
      context: [],
    },
    chars: quotes.reduce((sum, quote) => sum + quote.length, claim.length),
  };
}

/** Whether a verdict lets a dream step retire a memory: supported, at `minConfidence` or more. */
export const supports = (verdict: Verdict, minConfidence: number): boolean =>
  verdict.outcome === 'answered' && verdict.supported && verdict.confidence >= minConfidence;
