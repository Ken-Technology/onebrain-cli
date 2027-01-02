import { type PgBoss, QUEUES, type QueueName } from '@onebrain/core';

/**
 * The jobs this worker no longer runs. Their queues stay: a job already waiting still ends, and an
 * older worker finds its queue again after a rollback.
 */
export const RETIRED: readonly QueueName[] = [
  QUEUES.activityRollup,
  QUEUES.qualityJudge,
  QUEUES.qualityRollup,
  QUEUES.digestEmail,
  QUEUES.recompress,
];

/** Reads a retired queue: does nothing, whatever the payload, so the job completes. */
export async function handle(): Promise<void> {}

/**
 * Takes the retired jobs' schedules out of the database. A schedule is a row in pgboss.schedule
 * that outlives the worker that wrote it, and pg-boss would send jobs from it for good. Done at
 * every start, not once in a migration: that runs while the old worker still does, which can write
 * the row again. No row, nothing happens.
 */
export async function unscheduleRetired(queue: Pick<PgBoss, 'unschedule'>): Promise<void> {
  for (const name of RETIRED) await queue.unschedule(name);
}
