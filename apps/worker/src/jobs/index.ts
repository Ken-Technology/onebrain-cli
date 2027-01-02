import {
  JOB_PAYLOADS,
  type JobPayload,
  log,
  QUEUE_OPTIONS,
  QUEUES,
  type QueueName,
} from '@onebrain/core';
import {
  activeRuleWaits,
  anchorAudit,
  backfillContext,
  calibrateVerifiers,
  checkMemoryAccess,
  DREAM_STEPS,
  deleteSearchData,
  documentVectors,
  dreamTick,
  expireMessages,
  expireTranscripts,
  type LoopDeps,
  LoopWait,
  loopTick,
  mergeExtraction,
  moveTranscripts,
  pruneUsage,
  purgeAgentFiles,
  purgeDeleted,
  queueAccessApply,
  queueMessageSummaries,
  renewJobWords,
  rollupUsage,
  runAccessApply,
  runBatches,
  runDream,
  runErasure,
  runExtraction,
  runLoopJob,
  runSource,
  runWorkspaceDelete,
  settleEverywhere,
  settleWords,
  summarizeSource,
  sweepOriginals,
  sweepTranscripts,
  tendFolderProfiles,
  tendMemoryCounts,
  tickWakes,
  verifyMemory,
  writeMessageSummary,
} from '@onebrain/domain';
import { getEmbedder } from '../embed.ts';
import { getLoopDeps } from '../loop.ts';
import type { JobHandler } from '../work.ts';
import * as chunk from './chunk.ts';
import * as messageCheck from './message-check.ts';
import * as rebuild from './rebuild.ts';
import * as retired from './retired.ts';

export type { JobHandler };

// A payload holds ids only, never content, and what a job acts on it re-reads from the database:
// anyone who can send can name any workspace. A log line holds counts and ids only.

type Deps = Parameters<JobHandler>[0];

/** Each queue's schema, typed by its queue, so a handler's payload needs no cast. */
const schemas: { [Q in QueueName]: { parse: (payload: unknown) => JobPayload<Q> } } = JOB_PAYLOADS;

/** A handler that gets its queue's payload, checked against the queue's strict schema. */
const job =
  <Q extends QueueName>(
    queue: Q,
    run: (
      deps: Deps,
      payload: JobPayload<Q>,
      signal?: AbortSignal,
      retries?: number,
    ) => Promise<unknown>,
  ): JobHandler =>
  async (deps, payload, signal, retries) => {
    await run(deps, schemas[queue].parse(payload), signal, retries);
  };

/** A job of the loop: on a server without it (no DATABASE_LOOP_URL) it returns at once. */
const onLoop = <Q extends QueueName>(
  queue: Q,
  run: (loop: LoopDeps, payload: JobPayload<Q>, signal?: AbortSignal) => Promise<unknown>,
): JobHandler =>
  job(queue, async (deps, payload, signal) => {
    const loop = getLoopDeps(deps);
    if (loop) await run(loop, payload, signal);
  });

/**
 * For a loop job that completes when it has to wait (the cap, endpoint trouble, no endpoint): what
 * it was on stays as it was and the tick queues it again, with no retry spent.
 */
const waits = (error: unknown): void => {
  if (!(error instanceof LoopWait)) throw error;
};

/** A run of the loop whose report is logged. */
const report =
  (line: string, run: (loop: LoopDeps) => Promise<Record<string, unknown>>) => (loop: LoopDeps) =>
    run(loop).then((done) => log.info(line, done), waits);

/** Every queue and the handler that reads it. */
export const jobs: Record<QueueName, JobHandler> = {
  [QUEUES.chunk]: chunk.handle,
  [QUEUES.rebuildIndex]: rebuild.handle,
  [QUEUES.messageCheck]: messageCheck.handle,
  [QUEUES.messageCheckBoard]: messageCheck.handleBoard,
  [QUEUES.messageCheckOlder]: messageCheck.handleOlder,
  [QUEUES.activityRollup]: retired.handle,
  [QUEUES.loopPropose]: retired.handle,
  [QUEUES.qualityJudge]: retired.handle,
  [QUEUES.qualityRollup]: retired.handle,
  [QUEUES.digestEmail]: retired.handle,
  [QUEUES.recompress]: retired.handle,

  // Writes each workspace's audit head to AUDIT_ANCHOR_FILE, or, without it, as one new object of
  // the anchors store a cloud file store brings (spec 6.4).
  [QUEUES.auditAnchor]: job(QUEUES.auditAnchor, async (deps) => {
    const { where, workspaces } = await anchorAudit(deps);
    if (where === 'none') {
      log.warn(
        'AUDIT_ANCHOR_FILE is not set and the file store is local; audit heads were not anchored',
      );
      return;
    }
    log.info('Audit heads anchored', { where, workspaces });
  }),

  // Finishes revoking a workspace key. deleteSearchData acts only after reading
  // workspace_keys.state as 'revoked'.
  [QUEUES.keyRevoke]: job(QUEUES.keyRevoke, async (deps, { workspaceId }, signal) => {
    const deleted = await deleteSearchData(deps.db, workspaceId, signal);
    // Every workspace's: the keys are digests, which name none. It costs a few embedding calls.
    documentVectors.clear();
    log.info('Search data deleted after key revoke', { workspaceId, ...deleted });
  }),

  // What was deleted more than 30 days ago, counted usage events older than 90 days, the files of
  // agents that ended and message texts older than 30 days. Each also when one before it threw: that
  // error goes on after them. The messages come last, as only their run keeps to a time of its own
  // and stops on the signal: what is left of the queue's 15 minutes is theirs.
  [QUEUES.purgeDeleted]: job(QUEUES.purgeDeleted, async (deps, _, signal) => {
    try {
      log.info('Deleted nodes purged', await purgeDeleted(deps));
    } finally {
      try {
        log.info('Old usage events deleted', await pruneUsage(deps));
      } finally {
        try {
          log.info('Files of ended agents deleted', await purgeAgentFiles(deps, { signal }));
        } finally {
          log.info('Old message texts deleted', await expireMessages(deps, { signal }));
        }
      }
    }
  }),

  // Stored originals no row points at. The sweep refuses to delete what looks like too much
  // (ORIGINALS_SWEEP_ALLOW). Scheduled after the purge.
  [QUEUES.originalsSweep]: job(QUEUES.originalsSweep, async (deps, _, signal) => {
    const swept = await sweepOriginals(deps, new Date(), signal);
    if (swept === null) log.info('Originals are off; nothing to sweep');
    else log.info('Originals swept', swept);
  }),

  // The same for the transcripts store (TRANSCRIPTS_SWEEP_ALLOW).
  [QUEUES.transcriptsSweep]: job(QUEUES.transcriptsSweep, async (deps, _, signal) => {
    const swept = await sweepTranscripts(deps, new Date(), signal);
    if (swept === null) log.info('Transcripts are kept in Postgres here; nothing to sweep');
    else log.info('Transcripts swept', swept);
  }),

  // Nothing until an operator starts it (transcripts_move_start): then stored session bodies move
  // to the transcripts store.
  [QUEUES.transcriptsMove]: job(QUEUES.transcriptsMove, async (deps, _, signal) => {
    const run = await moveTranscripts(deps, { signal });
    if (run.moved + run.skipped > 0) log.info('Moved stored transcripts', run);
  }),

  // Nothing, not even a query, where TRANSCRIPT_RETENTION is not on.
  [QUEUES.transcriptExpire]: job(QUEUES.transcriptExpire, async (deps, _, signal) => {
    const expired = await expireTranscripts(deps, { signal });
    if (expired) log.info('Transcripts expired', expired);
  }),

  // The first fill of the memory counts, then folds the rows the triggers added. A migration may not
  // read memories, so this is the one place the first fill runs.
  [QUEUES.memoryCounts]: job(QUEUES.memoryCounts, async (deps, _, signal) => {
    const run = await tendMemoryCounts(deps, { signal });
    if (run.filled > 0 || run.workspaces > 0 || run.compacted > 0) {
      log.info('Memory counts tended', run);
    }
  }),

  [QUEUES.folderProfiles]: job(QUEUES.folderProfiles, async (deps, { workspaceId }, signal) => {
    const run = await tendFolderProfiles(deps, getEmbedder(deps.env), { workspaceId, signal });
    if (run.workspaces > 0) log.info('Folder profiles tended', run);
  }),

  // runWorkspaceDelete acts only after reading the workspace's delete mark. A job that is stopped
  // fails, so the queue tries it again, and it goes on where it was.
  [QUEUES.workspaceDelete]: job(QUEUES.workspaceDelete, (deps, { workspaceId }, signal) =>
    runWorkspaceDelete(deps.db, workspaceId, { signal }),
  ),

  // Its last attempt ends the erasure failed instead of throwing, so none stays running.
  [QUEUES.erasure]: job(QUEUES.erasure, (deps, erasure, signal, retries = 0) => {
    const last = retries >= QUEUE_OPTIONS[QUEUES.erasure].retryLimit;
    return runErasure(deps, erasure, { signal, last });
  }),

  [QUEUES.usageRollup]: job(QUEUES.usageRollup, async (deps) => {
    log.info('Usage rolled up', await rollupUsage(deps));
  }),

  [QUEUES.chunkContext]: job(QUEUES.chunkContext, async (deps) => {
    log.info('Chunk context backfilled', await backfillContext(deps));
  }),

  // A run that logs a long list is the first after a deploy; a busy minute brings 40 to 100 pages.
  [QUEUES.wordsSettle]: job(QUEUES.wordsSettle, async (deps) => {
    const pages = await settleWords(deps);
    if (pages >= 250) log.info('Words settled', { pages });
  }),

  // Ends when the worker stops (`stopping`), not only when its own signal aborts: until then one
  // receiver that hangs would hold the queue's stop.
  [QUEUES.messageWake]: job(QUEUES.messageWake, async (deps, _, signal) => {
    const stops = [signal, deps.stopping].filter((one) => one !== undefined);
    const { againInMs: __, ...done } = await tickWakes(deps, { signal: AbortSignal.any(stops) });
    if (done.settled + done.told + done.called + done.failed + done.pruned > 0) {
      log.info('Wake webhooks looked after', done);
    }
  }),

  // Also on a server without DATABASE_LOOP_URL, for what needs a person because nobody answered.
  [QUEUES.messageSummaryTick]: job(QUEUES.messageSummaryTick, async (deps, _, signal) => {
    const { queue } = deps;
    if (!queue) throw new Error('This job sends jobs: it needs the queue');
    const done = await queueMessageSummaries({ ...deps, queue }, getLoopDeps(deps), { signal });
    if (done.unanswered + done.sent + done.failed > 0) log.info('Message board looked after', done);
  }),
  [QUEUES.messageSummary]: job(QUEUES.messageSummary, (deps, summary) =>
    writeMessageSummary(deps, getLoopDeps(deps), summary),
  ),

  [QUEUES.loopTick]: onLoop(QUEUES.loopTick, report('Loop tick', loopTick)),
  [QUEUES.loopBatch]: onLoop(QUEUES.loopBatch, report('Loop batches', runBatches)),
  // Where the loop is off: outcomes of captured sessions and the one-time instruction scan.
  [QUEUES.loopSettle]: onLoop(QUEUES.loopSettle, report('Loop settle', settleEverywhere)),
  [QUEUES.dreamTick]: onLoop(QUEUES.dreamTick, report('Dream tick', dreamTick)),
  [QUEUES.dreamFolder]: onLoop(QUEUES.dreamFolder, (loop, run, signal) =>
    runDream(loop, run, DREAM_STEPS, signal).catch(waits),
  ),
  [QUEUES.loopExtract]: onLoop(QUEUES.loopExtract, (loop, one) =>
    runExtraction(loop, one).catch(waits),
  ),
  [QUEUES.loopMerge]: onLoop(QUEUES.loopMerge, (loop, one) =>
    mergeExtraction(loop, one).catch(waits),
  ),
  // An admin's run: queues the sources created since a date, and without a date does nothing.
  [QUEUES.loopRun]: onLoop(QUEUES.loopRun, (loop, run) => runLoopJob(loop, run).catch(waits)),
  [QUEUES.loopSummarize]: onLoop(QUEUES.loopSummarize, (loop, one) =>
    summarizeSource(loop, one).catch(waits),
  ),
  [QUEUES.memoryVerify]: onLoop(QUEUES.memoryVerify, (loop, one) =>
    verifyMemory(loop, one).catch(waits),
  ),
  // A source was stored: read now, not at the next tick.
  [QUEUES.loopSource]: onLoop(QUEUES.loopSource, (loop, { workspaceId, sourceId }) =>
    runSource(loop, workspaceId, sourceId),
  ),
  // Without the loop a new memory stays with its person.
  [QUEUES.accessCheck]: onLoop(QUEUES.accessCheck, (loop, { workspaceId, memoryId }) =>
    checkMemoryAccess(loop, workspaceId, memoryId),
  ),
  [QUEUES.verifierCalibrate]: onLoop(QUEUES.verifierCalibrate, async (loop) => {
    log.info('Verifier calibration', await calibrateVerifiers(loop));
  }),

  // One access rule: its preview, its apply once it is on, what waits once it is gone. One that ran
  // out of its minutes, or a preview that gave its place to a rule switched on, goes on in a new job.
  // Then the jobs of a team agent's own key whose words are from before the newest rule are due once:
  // a quiet workspace has no check of its messages that would do it.
  [QUEUES.accessApply]: job(QUEUES.accessApply, async (deps, { workspaceId, ruleId }, signal) => {
    const loop = getLoopDeps(deps);
    if (!loop) return;
    const wanted = () => activeRuleWaits(deps.db);
    const outcome = await runAccessApply(loop, workspaceId, ruleId, signal, wanted);
    if (outcome === 'more' || outcome === 'first') {
      await queueAccessApply(loop, workspaceId, ruleId, { first: outcome === 'first' });
    }
    await renewJobWords(deps, workspaceId);
  }),
};
