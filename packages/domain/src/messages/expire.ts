import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pgErrorCode } from '../errors.ts';

/**
 * How long a message's text is kept. Not a setting: message_text_expire never takes a later cutoff than this
 * before the database's clock.
 */
export const MESSAGE_KEEP_DAYS = 30;
/**
 * Messages one batch empties, in its own transaction with one message.expire event; a send waits at most for
 * the end of one.
 */
export const EXPIRE_BATCH = 500;
/**
 * A run starts no batch after this. The other 5 of its queue's 15 minutes are for what the job deletes before
 * it.
 */
const BUDGET_MS = 600_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type MessagesExpired = {
  outcome: 'done' | 'stopped' | 'budget';
  workspaces: number; // that had a text deleted
  messages: number; // texts deleted
  failed: number; // workspaces that stopped on an error; the next run takes them again
};

/**
 * Part of the daily purge-deleted job: deletes the text of agent messages older than MESSAGE_KEEP_DAYS, its
 * search words and a talk's copy of a question; a talk that needed a person only for it is settled. The row
 * and what came out of the talk stay. Also with messages off or the key revoked, as nothing is decrypted. The
 * rest waits for the next night. Logs ids and counts.
 */
export async function expireMessages(
  deps: { db: Db },
  options: {
    now?: Date;
    signal?: AbortSignal | undefined;
    budgetMs?: number;
    batch?: number;
  } = {},
): Promise<MessagesExpired> {
  const { signal, budgetMs = BUDGET_MS, batch = EXPIRE_BATCH } = options;
  const started = Date.now();
  const now = options.now?.getTime() ?? started;
  const before = new Date(now - MESSAGE_KEEP_DAYS * DAY_MS).toISOString();
  const requestId = randomUUID();
  const report: MessagesExpired = { outcome: 'done', workspaces: 0, messages: 0, failed: 0 };
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const due = await deps.db.execute<{ id: string }>(
    sql`select message_expire_workspaces(${before}::timestamptz) as id`,
  );
  for (const { id: workspaceId } of due) {
    let gone = 0;
    try {
      let last = batch;
      while (last >= batch) {
        if (signal?.aborted) report.outcome = 'stopped';
        else if (Date.now() - started >= budgetMs) report.outcome = 'budget';
        if (report.outcome !== 'done') break;
        last = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
          await tx.execute(sql`select set_config('app.request_id', ${requestId}, true)`);
          const [row] = await tx.execute<{ gone: number }>(
            sql`select message_text_expire(${before}::timestamptz, ${batch}::int) as gone`,
          );
          return row?.gone ?? 0;
        });
        gone += last;
        report.messages += last;
      }
    } catch (error) {
      report.failed += 1;
      // The error's name and SQLSTATE only: a database error's message holds the query's parameters.
      log.error('Could not delete the text of old messages', {
        workspaceId,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
    if (gone > 0) report.workspaces += 1;
    if (report.outcome !== 'done') break;
  }
  return report;
}

/**
 * Part of the daily purge-deleted job: deletes which files a session changed and which pairs were told, a day
 * after the session ended (purge_agent_files), so changes are looked up among a day's sessions. 100 sessions
 * a page, one transaction each. The rest waits for the next night.
 */
export async function purgeAgentFiles(
  deps: { db: Db },
  options: { signal?: AbortSignal | undefined; page?: number } = {},
): Promise<{ files: number }> {
  let files = 0;
  let after: string | null = null;
  do {
    const [row]: { last: string | null; files: number }[] = await deps.db.execute(
      sql`select last, files from purge_agent_files(${after}::uuid, ${options.page ?? 100}::int)`,
    );
    files += row?.files ?? 0;
    after = row?.last ?? null;
  } while (after && !options.signal?.aborted);
  return { files };
}
