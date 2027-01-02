import { randomUUID } from 'node:crypto';
import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { encryptField } from '../crypto/index.ts';
import type { WorkerDeps } from '../types.ts';
import { hasEnded } from './ended.ts';
import { countMessage, TEXT_COLUMN } from './talks.ts';

// What the worker's passes for a wake webhook (wake.ts) and for a pool (pool-move.ts) both write.

/**
 * A notice from One Brain in one session's own job, which only its person reads. With `replyTo` it ends the
 * wait for that question's answer and wakes the asker.
 */
export async function writeNotice(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  to: { id: string; personId: string; jobId: string },
  text: string,
  replyTo: string | null,
): Promise<void> {
  const id = randomUUID();
  const sealed = await encryptField(tx, deps, workspaceId, TEXT_COLUMN, id, text);
  await tx.execute(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_person_id, to_id, to_person_id,
                                reply_to, text_enc, ready_at, job_id, audience_id, access_checked_at)
    values (${id}, ${workspaceId}, 'notice', 'ready', ${to.personId}, ${to.id}, ${to.personId},
            ${replyTo}, ${Buffer.from(sealed)}, now(), ${to.jobId}, ${to.personId}, now())`);
  await countMessage(tx, id, text);
}

/** Session `s`, in `r`, has not ended. */
export const live = (s: SQL, r: SQL): SQL => sql`not ${hasEnded(s, r)}`;
