import { z } from '@hono/zod-openapi';
import { DEFERRED_REASONS } from '@onebrain/db';
import { PathSchema, RefSchema } from './common.ts';

const ModeSchema = z.enum(['batch', 'direct']);
const PausedSchema = z.enum(['cap', 'endpoint']);
const count = z.number().int();

export const LoopSettingsSchema = z
  .object({
    enabled: z.boolean(),
    mode: ModeSchema,
    endpoint: z.string().nullable().openapi({
      description: "A name from this server's list; null is the server's default chain",
    }),
    hasKey: z.boolean().openapi({
      description: 'Whether the workspace brought its own key. The key itself never comes back',
    }),
    monthlyCapCents: count.nullable(),
    pausedReason: PausedSchema.nullable(),
    endpoints: z
      .array(
        z.object({
          name: z.string(),
          shape: z.enum(['openai', 'anthropic']),
          model: z.string(),
          batch: z.enum(['openai', 'anthropic', 'none']),
          hasServerKey: z.boolean(),
          verifierCalibrated: z.boolean().openapi({
            description:
              'Whether this endpoint has a recorded calibration as a verifier. The loop applies a change by itself only through a calibrated one',
          }),
        }),
      )
      .openapi({
        description:
          "The model endpoints this server's operator lists. Choosing one sends it the text of the sessions and files the loop reads, private ones included",
      }),
    defaultChain: z.array(z.string()),
  })
  .openapi('LoopSettings');

export const LoopSettingsBody = z
  .object({
    enabled: z.boolean().optional(),
    mode: ModeSchema.optional(),
    endpoint: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/)
      .nullable()
      .optional(),
    key: z.string().min(1).max(500).nullable().optional().openapi({
      description:
        'Write only. A string sets it, null clears it, absent keeps it for the same endpoint only',
    }),
    monthlyCapCents: count.min(0).max(10_000_000).optional(),
  })
  .openapi('LoopSettingsInput');

export const LoopStatusSchema = z
  .object({
    enabled: z.boolean(),
    paused: PausedSchema.nullable(),
    accessCheckWaits: z.string().nullable().openapi({
      description:
        'One sentence while memories wait for their check against the access rules because its model does not answer. Learning may go on meanwhile, so paused does not say it',
    }),
    sourcesWaiting: count,
    memoriesThisMonth: count,
    proposals: z.object({
      pending: count,
      applied: count,
      deferred: count.optional(),
      dropped: count.optional(),
      deferredByReason: z.partialRecord(z.enum(DEFERRED_REASONS), count).optional().openapi({
        description:
          'The deferred ones by why they wait: gate (not checked yet, or an answer it could not use), uncalibrated (the verifier has no calibration yet), cap, endpoint, skill',
      }),
    }),
    usage: z.object({
      calls: count,
      charsRead: count,
      pagesRead: count.openapi({ description: 'charsRead / 3000, rounded up' }),
      inputTokens: count,
      cachedTokens: count,
      outputTokens: count,
      costCents: z.number(),
      inFlightCents: count.openapi({
        description:
          'What the batches still at the provider may cost, rounded up: counted against the cap until they close',
      }),
    }),
    monthlyCapCents: count.nullable(),
    lastRun: z
      .object({
        at: z.iso.datetime(),
        kind: z.enum(['first_pass', 'old_sources']),
        queued: count,
      })
      .nullable(),
    transcripts: z
      .object({ dueIn30Days: count, waitingForSummary: count, neverRead: count })
      .openapi({
        description:
          'Sessions whose transcript is removed in the next 30 days, those waiting for their summary, and those due that the loop never read. Zero where TRANSCRIPT_RETENTION is off',
      }),
  })
  .openapi('LoopStatus');

export const RunLoopBody = z
  .object({
    sourcesSince: z.iso.date().optional().openapi({
      description:
        'YYYY-MM-DD. With it, the sources created since then are queued; without it, the run does nothing',
    }),
  })
  .openapi('RunLoopBody');

export const LoopRunReportSchema = z.object({ started: z.literal(true) }).openapi('LoopRunReport');

export const LoopLockBody = z
  .object({
    path: PathSchema.openapi({
      description: 'A file or a folder. Everything under a folder is locked with it',
    }),
  })
  .openapi('LoopLockBody');

export const LoopLockSchema = z
  .object({
    path: z.string(),
    nodeId: z.uuid(),
    lockedAt: z.iso.datetime(),
  })
  .openapi('LoopLock');

const query = (name: string) => ({ param: { name, in: 'query' as const } });
// Any number passes: the domain function refuses what is not a whole number from 1 to 90. The
// type is named, or the generator writes a coerced number with no bounds as number or null.
const days = z.coerce
  .number()
  .optional()
  .openapi({ ...query('days'), type: 'number', description: 'A whole number from 1 to 90' });

export const LoopOverviewSchema = z
  .object({
    enabled: z.boolean(),
    paused: PausedSchema.nullable(),
    pendingImprovements: count,
    acceptedThisWeek: count,
    memoriesThisWeek: count,
    lastRunAt: z.iso.datetime().nullable(),
    deferred: count.optional(),
    dropped: count.optional(),
    applied: count.optional(),
  })
  .openapi('LoopOverview');

export const LoopActivityQuery = z.object({
  days,
  tz: z
    .string()
    .max(64)
    .optional()
    .openapi({ ...query('tz'), description: 'An IANA zone name; UTC when left out' }),
});

export const LoopDaySchema = z
  .object({
    date: z.string().openapi({ description: 'YYYY-MM-DD' }),
    sourcesRead: count,
    memories: count,
    proposed: count,
    accepted: count,
    dismissed: count,
  })
  .openapi('LoopDay');

export const LoopLockEntrySchema = z
  .object({ path: z.string(), lockedAt: z.iso.datetime(), lockedBy: RefSchema })
  .openapi('LoopLockEntry');

export const LoopUsageQuery = z.object({ days });

export const LoopUsageDaySchema = z
  .object({
    date: z.string().openapi({ description: 'YYYY-MM-DD, a UTC day' }),
    jobKind: z.string(),
    pagesRead: count,
    costCents: z.number(),
  })
  .openapi('LoopUsageDay');
