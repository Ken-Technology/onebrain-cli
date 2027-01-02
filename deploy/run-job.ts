/**
 * Sends one job now, which the worker then runs, for a job that otherwise runs only on its
 * schedule:
 *   node deploy/run-job.ts <queue> [--workspace <workspace id> --source <source id>]
 * (DATABASE_URL: the admin connection, as deploy/rebuild-index.ts takes it). transcript-expire,
 * transcripts-move, transcripts-sweep and audit-anchor take no ids. loop-summarize takes both, the
 * source id as its singleton key and the priority of a session stored now, as the loop's tick sends
 * it. Prints the job's id, or that a job of that kind already waits. Any other queue, or missing or
 * extra ids, prints the usage and exits 2.
 */
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createQueue,
  FRESH_SUMMARY_PRIORITY,
  type JobSender,
  loopSummarizeJob,
  QUEUES,
  sendJob,
} from '../packages/core/src/index.ts';

/** The queues an operator may send one job to, and nothing else. */
export const RUN_JOB_QUEUES = [
  QUEUES.transcriptExpire,
  QUEUES.transcriptsMove,
  QUEUES.transcriptsSweep,
  QUEUES.auditAnchor,
  QUEUES.loopSummarize,
] as const;
type RunJobQueue = (typeof RUN_JOB_QUEUES)[number];

export const RUN_JOB_USAGE = [
  'Usage: node deploy/run-job.ts <queue> [--workspace <workspace id> --source <source id>]',
  `<queue> is one of: ${RUN_JOB_QUEUES.join(', ')}.`,
  `${QUEUES.loopSummarize} needs --workspace and --source; the others take neither.`,
  'DATABASE_URL is the admin connection. The worker runs the job.',
].join('\n');

/** One job to send, as parseRunJob reads it from the command line. */
export type RunJob =
  | { queue: Exclude<RunJobQueue, typeof QUEUES.loopSummarize> }
  | { queue: typeof QUEUES.loopSummarize; workspaceId: string; sourceId: string };

/** The job the arguments name, or null when they name none: the caller prints the usage. */
export function parseRunJob(args: string[]): RunJob | null {
  let parsed: { values: { workspace?: string; source?: string }; positionals: string[] };
  try {
    parsed = parseArgs({
      args,
      options: { workspace: { type: 'string' }, source: { type: 'string' } },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    return null; // an option it does not know, or one without its value
  }
  const { positionals, values } = parsed;
  const queue = RUN_JOB_QUEUES.find((name) => name === positionals[0]);
  if (!queue || positionals.length !== 1) return null;
  if (queue !== QUEUES.loopSummarize) {
    return values.workspace === undefined && values.source === undefined ? { queue } : null;
  }
  // The queue's own payload schema: two ids, nothing else.
  const ids = loopSummarizeJob.safeParse({
    workspaceId: values.workspace,
    sourceId: values.source,
  });
  return ids.success ? { queue, ...ids.data } : null;
}

/** Sends the job through sendJob. Answers its id, or null when a job of that kind already waits. */
export async function sendRunJob(queue: JobSender, job: RunJob): Promise<string | null> {
  if (job.queue === QUEUES.loopSummarize) {
    const payload = { workspaceId: job.workspaceId, sourceId: job.sourceId };
    return sendJob(queue, QUEUES.loopSummarize, payload, {
      singletonKey: job.sourceId,
      priority: FRESH_SUMMARY_PRIORITY,
    });
  }
  return sendJob(queue, job.queue, {});
}

/**
 * Opens a sender on `databaseUrl`, sends the job and stops. As the admin, like rebuild-index.ts's
 * sends: a superuser, or a database service's admin that holds onebrain_owner (the migrate step
 * grants it with INHERIT where the admin is no superuser), and onebrain_owner owns pgboss.
 */
export async function runJob(databaseUrl: string, job: RunJob): Promise<string | null> {
  const boss = createQueue(databaseUrl);
  await boss.start();
  try {
    return await sendRunJob(boss, job);
  } finally {
    await boss.stop({ graceful: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const job = parseRunJob(process.argv.slice(2));
  if (!job) {
    console.error(RUN_JOB_USAGE);
    process.exit(2);
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  const id = await runJob(databaseUrl, job);
  console.log(
    id === null
      ? `A ${job.queue} job already waits: nothing was sent`
      : `Sent ${job.queue} job ${id}`,
  );
}
