import { PgBoss, type SendOptions } from 'pg-boss';
import { z } from 'zod';

export type { Job, JobResult, PgBoss, WorkOptions } from 'pg-boss';

/** Every queue the API sends to and the worker reads from. The migrate step creates them. */
export const QUEUES = {
  chunk: 'chunk',
  rebuildIndex: 'rebuild-index',
  auditAnchor: 'audit-anchor',
  keyRevoke: 'key-revoke',
  purgeDeleted: 'purge-deleted',
  // Web Stage 3: the daily sweep of stored originals no row points at. activity-rollup is retired:
  // nothing sends it any more, and its queue stays (apps/worker/src/jobs/retired.ts).
  originalsSweep: 'originals-sweep',
  activityRollup: 'activity-rollup',
  // The loop (AMEM-62): the two scheduled jobs, one job per model call, and an admin's run.
  loopTick: 'loop-tick',
  loopBatch: 'loop-batch',
  loopExtract: 'loop-extract',
  loopMerge: 'loop-merge',
  loopPropose: 'loop-propose',
  loopRun: 'loop-run',
  // S-tier memory: one job per memory an agent saved, the use rollup, the dream pass (an hourly
  // check and one job per folder), one job per erasure request and the hourly backfill of chunk
  // context. quality-judge, quality-rollup and digest-email are retired, like activity-rollup.
  memoryVerify: 'memory-verify',
  usageRollup: 'usage-rollup',
  dreamTick: 'dream-tick',
  dreamFolder: 'dream-folder',
  qualityJudge: 'quality-judge',
  qualityRollup: 'quality-rollup',
  erasure: 'erasure',
  digestEmail: 'digest-email',
  chunkContext: 'chunk-context',
  // Task 134: every 5 minutes, the deferred and pending rows of the workspaces where the loop is off.
  loopSettle: 'loop-settle',
  // DEV-16858: every minute, while an operator has it started, stored v1 values rewritten as v2.
  recompress: 'recompress',
  // Task 132: the worker measures each endpoint the gates call as the verifier (S-tier D8).
  verifierCalibrate: 'verifier-calibrate',
  // DEV-17155: an admin's DELETE workspace, carried out (minutes for a large one).
  workspaceDelete: 'workspace-delete',
  // Cloud (DEV-20381): the nightly sweep of transcript objects no row names, the move of stored
  // session bodies to the transcripts store (every minute, off until an operator starts it), the
  // daily removal of transcripts past their keep time, and one summary per session.
  transcriptsSweep: 'transcripts-sweep',
  transcriptsMove: 'transcripts-move',
  transcriptExpire: 'transcript-expire',
  loopSummarize: 'loop-summarize',
  // DEV-20542: every 5 minutes, the first fill of the memory counts and the fold of their rows.
  memoryCounts: 'memory-counts',
  // DEV-20545: every 6 hours and after each save of a folder map, the map folders' profiles and
  // the tuning of the router's similarity step.
  folderProfiles: 'folder-profiles',
  // Memory only (DEV-32585). createSource sends loop-source (DEV-32621), the loop's tick
  // (DEV-32615) access-check, and a change of the rules access-apply (DEV-32619).
  loopSource: 'loop-source', // a source was stored: queue its extraction now, not at the next tick
  accessCheck: 'access-check', // one memory waits for its check against the access rules
  messageCheck: 'message-check', // DEV-33773: so do a workspace's messages to a teammate's agent
  messageCheckBoard: 'message-check-board', // every minute: lost checks, and who may read the others
  messageCheckOlder: 'message-check-older', // DEV-34665: messages from before a rule are judged by it
  accessApply: 'access-apply', // judge, hide or open old memories for one rule
  // The message board (DEV-33779): every minute what is due, and one model call for each of those.
  messageSummaryTick: 'message-summary-tick',
  messageSummary: 'message-summary',
  // DEV-34829: every minute, the wake webhooks: what the worker did not hear of when it happened.
  messageWake: 'message-wake',
  // DEV-35179: every minute, the new rows' words go from the indexes' waiting lists into the indexes.
  wordsSettle: 'words-settle',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

// Payloads hold ids only, never content. Strict, so a payload with anything else is refused.
// What to work on beyond those ids comes from the database and the file store.
const empty = z.strictObject({}); // a scheduled job over every workspace, and every retired one
const inWorkspace = z.strictObject({ workspaceId: z.uuid() });
const extraction = z.strictObject({ workspaceId: z.uuid(), extractionId: z.uuid() });
const ofSource = z.strictObject({ workspaceId: z.uuid(), sourceId: z.uuid() });

// `force` re-chunks an owner whose chunks are already current (a rebuild after a chunker change);
// without it a chunk job skips such an owner. `bulk` (an import, a rebuild, the sweep) writes
// chunks only; an ordinary job then embeds them, and the sweep's fill pass embeds a bulk job's.
export const chunkJob = z.strictObject({
  workspaceId: z.uuid(),
  ownerKind: z.enum(['file_version', 'memory']),
  ownerId: z.uuid(),
  force: z.literal(true).optional(),
  bulk: z.literal(true).optional(),
});
// rebuild-index: one workspace, or the 15-minute sweep of what was never chunked, in every workspace.
// The sweep looks at the owners and chunks since its last clean pass, at most a day back, and about
// once an hour at the whole day of owners; with `full` (nightly, queueFullSweep) at all.
export const rebuildJob = z.union([
  inWorkspace,
  z.strictObject({ workspaceId: z.uuid(), force: z.literal(true) }), // re-chunk every owner
  z.strictObject({ sweep: z.literal(true), full: z.literal(true).optional() }),
  z.strictObject({ workspaceId: z.uuid(), reembed: z.literal(true) }), // task 28: re-embed, never re-chunk
]);
// loop-propose. nodeId is the file or skill to change, or the folder a new file or skill goes in.
// privateTo is set for a proposal drawn from one person's private memories. fix and reverify
// (S-tier memory) name the file to correct or to check again; reverify may name no memory.
const loopProposeJob = z.strictObject({
  workspaceId: z.uuid(),
  kind: z.enum(['edit', 'new-file', 'new-skill', 'fix', 'reverify']),
  nodeId: z.uuid(),
  privateTo: z.uuid().nullable(),
  memoryIds: z.array(z.uuid()).max(60),
});
// loop-run: the first pass, or with a date (YYYY-MM-DD) the sources created since then.
const loopRunJob = z.strictObject({
  workspaceId: z.uuid(),
  sourcesSince: z.iso.date().optional(),
});
export const loopSummarizeJob = ofSource;
export const loopSourceJob = ofSource;
export const accessCheckJob = z.strictObject({ workspaceId: z.uuid(), memoryId: z.uuid() });
export const messageCheckJob = inWorkspace; // every message of it that waits
export const messageCheckBoardJob = empty; // every workspace: the database says which
export const messageCheckOlderJob = inWorkspace; // every older message of it
export const accessApplyJob = z.strictObject({ workspaceId: z.uuid(), ruleId: z.uuid() });
export const messageSummaryTickJob = empty;
// message-summary: one model call for the message board. Ids and a time only.
export const messageSummaryJob = z.union([
  z.strictObject({ workspaceId: z.uuid(), talkId: z.uuid() }),
  z.strictObject({ workspaceId: z.uuid(), jobId: z.uuid() }),
  z.strictObject({
    workspaceId: z.uuid(),
    personId: z.uuid(),
    since: z.iso.datetime(),
    talkIds: z.array(z.uuid()).min(1).max(40),
  }),
]);
export const messageWakeJob = empty;

/** The payload schema of each queue. sendJob checks it before sending, the worker on receipt. */
export const JOB_PAYLOADS = {
  [QUEUES.chunk]: chunkJob,
  [QUEUES.rebuildIndex]: rebuildJob,
  [QUEUES.auditAnchor]: empty,
  [QUEUES.keyRevoke]: inWorkspace,
  [QUEUES.purgeDeleted]: empty,
  [QUEUES.originalsSweep]: empty,
  [QUEUES.activityRollup]: empty,
  [QUEUES.loopTick]: empty,
  [QUEUES.loopBatch]: empty,
  [QUEUES.loopExtract]: extraction,
  [QUEUES.loopMerge]: extraction,
  [QUEUES.loopPropose]: loopProposeJob,
  [QUEUES.loopRun]: loopRunJob,
  [QUEUES.memoryVerify]: z.strictObject({ workspaceId: z.uuid(), memoryId: z.uuid() }),
  [QUEUES.usageRollup]: empty,
  [QUEUES.dreamTick]: empty,
  [QUEUES.dreamFolder]: z.strictObject({ workspaceId: z.uuid(), runId: z.uuid() }),
  [QUEUES.qualityJudge]: empty,
  [QUEUES.qualityRollup]: empty,
  [QUEUES.erasure]: z.strictObject({ workspaceId: z.uuid(), erasureId: z.uuid() }),
  [QUEUES.digestEmail]: empty,
  [QUEUES.chunkContext]: empty,
  [QUEUES.loopSettle]: empty,
  [QUEUES.recompress]: empty,
  [QUEUES.verifierCalibrate]: empty,
  [QUEUES.workspaceDelete]: inWorkspace,
  [QUEUES.transcriptsSweep]: empty,
  [QUEUES.transcriptsMove]: empty,
  [QUEUES.transcriptExpire]: empty,
  [QUEUES.loopSummarize]: loopSummarizeJob,
  [QUEUES.memoryCounts]: empty,
  // Every workspace with a folder map, or the one named (its map was saved, or a refresh asked for).
  [QUEUES.folderProfiles]: z.strictObject({ workspaceId: z.uuid().optional() }),
  [QUEUES.loopSource]: loopSourceJob,
  [QUEUES.accessCheck]: accessCheckJob,
  [QUEUES.messageCheck]: messageCheckJob,
  [QUEUES.messageCheckBoard]: messageCheckBoardJob,
  [QUEUES.messageCheckOlder]: messageCheckOlderJob,
  [QUEUES.accessApply]: accessApplyJob,
  [QUEUES.messageSummaryTick]: messageSummaryTickJob,
  [QUEUES.messageSummary]: messageSummaryJob,
  [QUEUES.messageWake]: messageWakeJob,
  [QUEUES.wordsSettle]: empty,
} as const satisfies Record<QueueName, z.ZodType>;
export type JobPayload<Q extends QueueName> = z.infer<(typeof JOB_PAYLOADS)[Q]>;
export type ChunkJob = JobPayload<typeof QUEUES.chunk>;
export type WorkspaceJob = JobPayload<typeof QUEUES.keyRevoke>;
export type RebuildJob = JobPayload<typeof QUEUES.rebuildIndex>;
export type LoopExtractionJob = JobPayload<typeof QUEUES.loopExtract>;
export type DraftJob = JobPayload<typeof QUEUES.loopPropose>;
export type LoopRunJob = JobPayload<typeof QUEUES.loopRun>;
export type MemoryVerifyJob = JobPayload<typeof QUEUES.memoryVerify>;
export type DreamFolderJob = JobPayload<typeof QUEUES.dreamFolder>;
export type ErasureJob = JobPayload<typeof QUEUES.erasure>;
export type LoopSummarizeJob = JobPayload<typeof QUEUES.loopSummarize>;
export type FolderProfilesJob = JobPayload<typeof QUEUES.folderProfiles>;
export type LoopSourceJob = JobPayload<typeof QUEUES.loopSource>;
export type AccessCheckJob = JobPayload<typeof QUEUES.accessCheck>;
export type MessageCheckJob = JobPayload<typeof QUEUES.messageCheck>;
export type MessageCheckOlderJob = JobPayload<typeof QUEUES.messageCheckOlder>;
export type AccessApplyJob = JobPayload<typeof QUEUES.accessApply>;
export type MessageSummaryJob = JobPayload<typeof QUEUES.messageSummary>;

/** What sendJob needs of a queue, so tests can pass a stub. */
export type JobSender = Pick<PgBoss, 'send'>;

const RETRIES = { retryLimit: 2, retryDelay: 30, retryBackoff: true } as const;
/** How long pg-boss keeps a finished job of a busy queue (QUEUE_OPTIONS), in seconds. */
const ONE_DAY = { deleteAfterSeconds: 86_400 } as const;

/**
 * Every queue's own numbers, so a pg-boss upgrade cannot change them: a job may run 15 minutes
 * (pg-boss then fails it into retry and aborts its signal), and is retried twice, 30 seconds and
 * then about a minute later. The chunk queue gets an hour: the worker fetches 20 chunk jobs at a
 * time, pg-boss bounds the whole batch by its longest expiry (manager.js #processJobs) and on a
 * timeout fails every job of the batch, the finished ones too, and 20 large files can take more
 * than 15 minutes to embed. The chunk queue is `short`: at most one waiting job per singleton
 * key, so a write, the sweep and a rebuild never queue the same owner twice (chunkKey). The loop's
 * queues get 15 minutes, and a job that waits (the cap, endpoint trouble) completes, so retryLimit
 * 2 is only spent on real failures. The chunk, memory-verify, loop and access queues (a job per
 * memory, per window, per merge) and chunk-context keep a finished job one day (ONE_DAY), not
 * pg-boss's seven: nothing reads a finished job, and seven days of them make pgboss.job far
 * larger than its waiting jobs. A job keeps the number its queue had when it was inserted.
 */
export const QUEUE_OPTIONS: Record<
  QueueName,
  typeof RETRIES & { readonly expireInSeconds: number; readonly deleteAfterSeconds?: number }
> = {
  [QUEUES.chunk]: { ...RETRIES, expireInSeconds: 3_600, ...ONE_DAY },
  [QUEUES.rebuildIndex]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.auditAnchor]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.keyRevoke]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.purgeDeleted]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.originalsSweep]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.activityRollup]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.loopTick]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.loopBatch]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.loopExtract]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.loopMerge]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.loopPropose]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.loopRun]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.memoryVerify]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.usageRollup]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.dreamTick]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.dreamFolder]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.qualityJudge]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.qualityRollup]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.erasure]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.digestEmail]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.chunkContext]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.loopSettle]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.recompress]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  // One pass of the calibration set is up to 100 calls in a row, so it gets an hour.
  [QUEUES.verifierCalibrate]: { ...RETRIES, expireInSeconds: 3_600 },
  // Its delete may run 15 minutes (runWorkspaceDelete's statement_timeout), so it ends first.
  [QUEUES.workspaceDelete]: { ...RETRIES, expireInSeconds: 1_200 },
  [QUEUES.transcriptsSweep]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.transcriptsMove]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.transcriptExpire]: { ...RETRIES, expireInSeconds: 900 },
  [QUEUES.loopSummarize]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  // A run works at most 4 minutes (MEMORY_COUNTS_BUDGET_MS) and the next goes on from its cursor.
  [QUEUES.memoryCounts]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  // A run is two statements a workspace; a few jobs a day, so pg-boss's seven days of history.
  [QUEUES.folderProfiles]: { ...RETRIES, expireInSeconds: 900 },
  // A job per stored source and per saved memory, so a finished one is kept one day.
  [QUEUES.loopSource]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.accessCheck]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.messageCheck]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.messageCheckBoard]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  // A run works at most 10 minutes (judgeOlderMessages) and the next one goes on.
  [QUEUES.messageCheckOlder]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.accessApply]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.messageSummaryTick]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.messageSummary]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.messageWake]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
  [QUEUES.wordsSettle]: { ...RETRIES, expireInSeconds: 900, ...ONE_DAY },
};
export const QUEUE_POLICIES: Record<QueueName, 'standard' | 'short' | 'exclusive'> = {
  [QUEUES.chunk]: 'short',
  [QUEUES.rebuildIndex]: 'standard',
  [QUEUES.auditAnchor]: 'standard',
  [QUEUES.keyRevoke]: 'standard',
  [QUEUES.purgeDeleted]: 'standard',
  [QUEUES.originalsSweep]: 'standard',
  [QUEUES.activityRollup]: 'standard',
  [QUEUES.loopTick]: 'standard',
  [QUEUES.loopBatch]: 'standard',
  [QUEUES.loopExtract]: 'short',
  [QUEUES.loopMerge]: 'short',
  [QUEUES.loopPropose]: 'short',
  [QUEUES.loopRun]: 'standard',
  // One waiting memory-verify job per memory (memoryVerifyKey).
  [QUEUES.memoryVerify]: 'short',
  [QUEUES.usageRollup]: 'standard',
  [QUEUES.dreamTick]: 'standard',
  [QUEUES.dreamFolder]: 'standard',
  [QUEUES.qualityJudge]: 'standard',
  [QUEUES.qualityRollup]: 'standard',
  [QUEUES.erasure]: 'standard',
  [QUEUES.digestEmail]: 'standard',
  [QUEUES.chunkContext]: 'standard',
  [QUEUES.loopSettle]: 'standard',
  // One recompress job queued or running at a time, across workers: the schedule's send every
  // minute is dropped while one runs (up to 10 minutes), and two workers in a deploy's overlap
  // never rewrite at once.
  [QUEUES.recompress]: 'exclusive',
  // Short: a deploy's workers each send one at start, and one waiting run is enough.
  [QUEUES.verifierCalibrate]: 'short',
  // One job queued or running per workspace (the send's singletonKey is the workspace id): a
  // second DELETE while one waits or runs queues nothing.
  [QUEUES.workspaceDelete]: 'exclusive',
  [QUEUES.transcriptsSweep]: 'standard',
  // One move job queued or running at a time, like recompress: the schedule's send every minute is
  // dropped while one runs, and two workers in a deploy's overlap never move at once.
  [QUEUES.transcriptsMove]: 'exclusive',
  [QUEUES.transcriptExpire]: 'standard',
  // Short: one waiting job per session (the tick's send passes the source id as singletonKey),
  // so a session that still waits is not queued again on every tick.
  [QUEUES.loopSummarize]: 'short',
  // One memory-counts job queued or running at a time, across workers: two would only wait for
  // each other on a workspace's fill.
  [QUEUES.memoryCounts]: 'exclusive',
  // Short: one waiting run per workspace (folderProfilesKey), so saving a map twice queues one.
  [QUEUES.folderProfiles]: 'short',
  // Short: one waiting job per source, per memory and per rule. Every send must pass that id as its
  // singletonKey, or it shares the empty key with every other send without one.
  [QUEUES.loopSource]: 'short',
  [QUEUES.accessCheck]: 'short',
  [QUEUES.messageCheck]: 'short', // one waiting job per workspace (messageCheckKey)
  // One queued or running at a time, across workers: the next minute goes on where one stopped.
  [QUEUES.messageCheckBoard]: 'exclusive',
  // Short, one waiting job per workspace (messageCheckOlderKey). That one at most works is the job's own claim,
  // which ends with its worker. With `exclusive` a worker that crashed would keep the next one out until its job expires.
  [QUEUES.messageCheckOlder]: 'short',
  [QUEUES.accessApply]: 'short',
  // One run queued or going at a time, as recompress: a minute's send while one runs is dropped.
  [QUEUES.messageSummaryTick]: 'exclusive',
  [QUEUES.messageSummary]: 'short',
  // One run queued or going at a time, as the board's tick: the next minute finds what one left.
  [QUEUES.messageWake]: 'exclusive',
  [QUEUES.wordsSettle]: 'exclusive',
};

/** An import's chunk jobs wait behind every ordinary write's: pg-boss fetches higher priority first. */
export const BULK_PRIORITY = -10;
/**
 * The loop-summarize job of a session stored in the last day goes before every waiting job of the
 * stored backlog, which keeps the default priority (0): a session captured now gets its summary
 * within minutes, not after the backlog sent before it (queueSummaries).
 */
export const FRESH_SUMMARY_PRIORITY = 10;
/**
 * The loop-extract jobs of a source that just arrived (loop-source) and of the further windows of
 * one stored in the last day go before the backlog's, which the tick sends at the default priority
 * (0): what a session taught is searchable within minutes of its capture, not after the backlog.
 */
export const FRESH_EXTRACT_PRIORITY = 10;
/**
 * The chunk queue's singleton key: one waiting job per owner, and one waiting `force` job beside
 * it. A force job (a rebuild after a chunker change) must not be dropped behind an ordinary job
 * that waits for the same owner: that one would find the owner current and skip it.
 */
export const chunkKey = (job: Pick<ChunkJob, 'ownerKind' | 'ownerId' | 'force'>) =>
  `${job.ownerKind}:${job.ownerId}${job.force ? ':force' : ''}`;

/** The folder-profiles queue's singleton key: one waiting run per workspace, and one for all. */
export const folderProfilesKey = (job: FolderProfilesJob) => job.workspaceId ?? 'all';

/**
 * The singleton keys of the loop's short queues. Every send to loop-extract, loop-merge and
 * loop-propose passes its key: a short queue keeps one waiting job per key, and a send without one
 * shares the empty key with every other send without one.
 */
export const loopExtractionKey = (job: Pick<LoopExtractionJob, 'extractionId'>) => job.extractionId;
export const loopProposeKey = (job: Pick<DraftJob, 'kind' | 'nodeId' | 'privateTo'>) =>
  `${job.kind}:${job.nodeId}:${job.privateTo ?? '-'}`;
/** loop-source is a short queue: every send passes this key, so one job waits per source. */
export const loopSourceKey = (job: Pick<LoopSourceJob, 'sourceId'>) => job.sourceId;
/** memory-verify is a short queue too: every send passes this key, so one job waits per memory. */
export const memoryVerifyKey = (job: Pick<MemoryVerifyJob, 'memoryId'>) => job.memoryId;
/** access-check is a short queue too: every send passes this key, so one job waits per memory. */
export const accessCheckKey = (job: Pick<AccessCheckJob, 'memoryId'>) => job.memoryId;
/** And access-apply: one job waits per rule, also while another one of that rule runs. */
export const accessApplyKey = (job: Pick<AccessApplyJob, 'ruleId'>) => job.ruleId;
/**
 * message-check is a short queue too: every send passes this key, so one job waits per workspace,
 * however many of its messages do. A thousand messages of one workspace are then a few jobs, and
 * another workspace's one job is the next but one a reader takes.
 */
export const messageCheckKey = (job: Pick<MessageCheckJob, 'workspaceId'>) => job.workspaceId;
/** And message-check-older: one job waits per workspace, also while another one of it runs. */
export const messageCheckOlderKey = (job: Pick<MessageCheckOlderJob, 'workspaceId'>) =>
  job.workspaceId;
/** One waiting job for a talk, for a job, and for a reader's visit. */
export const messageSummaryKey = (job: MessageSummaryJob): string => {
  if ('talkId' in job) return job.talkId;
  return 'jobId' in job ? job.jobId : `${job.personId}:${job.since}`;
};

/**
 * Sends one job, after checking its payload against the queue's strict schema, so a payload with
 * content or a malformed id never reaches the queue. Every send goes through here. A handler still
 * re-reads what it acts on from the database: anyone who can send can name any workspace. Answers
 * null when a singleton key already has a waiting job.
 */
export async function sendJob<Q extends QueueName>(
  queue: JobSender,
  name: Q,
  payload: JobPayload<Q>,
  options?: Pick<SendOptions, 'priority' | 'singletonKey'>,
): Promise<string | null> {
  const data = JOB_PAYLOADS[name].parse(payload) as object;
  return options ? queue.send(name, data, options) : queue.send(name, data);
}

/**
 * A sender that can also insert many jobs in one statement: the API's queue (a folder delete queues
 * its cleanup that way), and the worker's for a rebuild and the sweep. onebrain_app may insert into
 * pgboss (migrate.ts), which is all pg-boss's insert does.
 */
export type JobInserter = Pick<PgBoss, 'send' | 'insert'>;

/** The worker's queue: it also queues the sweep's next pass (queueNextSweep). */
export type WorkerQueue = JobInserter & Pick<PgBoss, 'upsert'>;

/**
 * The singleton key of the sweep pass queued right after one whose fill work ran out of time. The
 * rebuild-index queue is `standard`, where a singleton key alone keeps nothing out, and every other
 * rebuild-index job (a workspace's rebuild or re-embed, the scheduled sweep) has none.
 */
export const NEXT_SWEEP_KEY = 'sweep:next';

/**
 * Queues the sweep to run again at once: the { sweep: true, full: true } job the nightly schedule
 * sends, so the unchunked owners and the re-embeds keep their turn ahead of the fills. Full, so a
 * backlog fills to its end however old it gets, a 15-minute pass's included: while passes follow
 * each other, a few seconds of reading every owner and chunk are small beside ten minutes of
 * embedding. pg-boss's upsert by singletonKey keeps at most one such job waiting (job_i13): a
 * second call while one waits changes nothing. The worker runs one rebuild-index job at a time, so
 * at most one runs.
 */
export async function queueNextSweep(queue: Pick<PgBoss, 'upsert'>): Promise<void> {
  const data = JOB_PAYLOADS[QUEUES.rebuildIndex].parse({ sweep: true, full: true }) as object;
  await queue.upsert(QUEUES.rebuildIndex, data, { singletonKey: NEXT_SWEEP_KEY });
}

/**
 * Queues a full sweep ({ sweep: true, full: true }), the nightly one's twin: for a job that took
 * the chunks or the vectors of owners older than the 15-minute pass's day (an erasure, a context
 * backfill) and leaves them for the sweep to index or embed again.
 */
export async function queueFullSweep(queue: JobSender): Promise<void> {
  await sendJob(queue, QUEUES.rebuildIndex, { sweep: true, full: true });
}

/**
 * Inserts many jobs of one queue in one statement, each payload checked as sendJob checks it. A job
 * whose singleton key already has a waiting job is skipped (pg-boss inserts on conflict do nothing).
 */
export async function insertJobs<Q extends QueueName>(
  queue: Pick<PgBoss, 'insert'>,
  name: Q,
  jobs: ({ payload: JobPayload<Q> } & Pick<SendOptions, 'priority' | 'singletonKey'>)[],
): Promise<void> {
  if (jobs.length === 0) return;
  await queue.insert(
    name,
    jobs.map(({ payload, ...options }) => ({
      data: JOB_PAYLOADS[name].parse(payload) as object,
      ...options,
    })),
  );
}

const SCHEMA = 'pgboss';

/** For the API ('sender') and the worker. It never creates or changes pg-boss's own tables. */
export function createQueue(databaseUrl: string, mode: 'sender' | 'worker' = 'sender'): PgBoss {
  const worker = mode === 'worker';
  return new PgBoss({
    connectionString: databaseUrl,
    schema: SCHEMA,
    migrate: false,
    supervise: worker,
    schedule: worker,
    // A sender writes nothing but jobs: the API role may only select and insert in pgboss.
    registerInstance: worker,
    // How long the worker keeps a connection it does not use (pg's own is 10 seconds). Its readers no
    // longer look for jobs by themselves (apps/worker/src/pickup.ts), so between the jobs that run every
    // minute the pool would close its connections and open them again, and the first job would wait.
    ...(worker ? { idleTimeoutMillis: 90_000 } : {}),
  });
}

/** For the migrate step only: creates pg-boss's schema and every queue, owned by onebrain_owner. */
export async function installQueues(adminUrl: string): Promise<void> {
  const boss = new PgBoss({
    connectionString: adminUrl,
    // Every connection runs as onebrain_owner from its first statement, so it owns what it creates.
    options: '-c role=onebrain_owner',
    max: 2, // many test databases migrate at once on one server
    schema: SCHEMA,
    supervise: false,
    schedule: false,
  });
  boss.on('error', () => {});
  await boss.start();
  try {
    for (const name of Object.values(QUEUES)) {
      const policy = QUEUE_POLICIES[name];
      await boss.createQueue(name, { ...QUEUE_OPTIONS[name], policy });
      await boss.updateQueue(name, QUEUE_OPTIONS[name]); // a queue created before keeps its old numbers otherwise
      // pg-boss will not change a policy through updateQueue. Each job copies its queue's policy
      // when it is inserted, and the short policy's unique index is on the shared job table, so
      // changing the row converts a queue created before for every job sent after.
      await boss
        .getDb()
        .executeSql(`update ${SCHEMA}.queue set policy = $2 where name = $1 and policy <> $2`, [
          name,
          policy,
        ]);
    }
  } finally {
    await boss.stop({ graceful: false });
  }
}
