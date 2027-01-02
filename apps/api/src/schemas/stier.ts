import { z } from '@hono/zod-openapi';
import { DEFERRED_REASONS, DROP_REASONS, REVERT_REASONS } from '@onebrain/db';
import { BATCH_LIMIT } from '@onebrain/domain';
import { PathSchema } from './common.ts';

const id = z.uuid();
const at = z.iso.datetime();
const count = z.number().int().min(0);
const ratio = z.object({ numerator: count, denominator: count });
const itemKind = z.enum(['memory', 'file', 'skill']);
const query = (name: string) => ({ param: { name, in: 'query' as const } });

export const WhySchema = z
  .object({
    tier: z.number().int().min(1).max(6),
    corroboration: count,
    confidence: z.number(),
    parts: z.record(z.string(), z.number()).openapi({
      description:
        'What each part adds: tier, verification, corroboration, use, reach, outcomes, overdue',
    }),
    sources: z.array(
      z.object({ sourceId: id, kind: z.string(), at, quote: z.string().nullable() }),
    ),
    use: z.object({
      shown: count.openapi({
        description:
          'How often a search, a recall or a brief showed it, counted once a day (UTC) for each person or agent',
      }),
      reads: count,
      cited: count,
      reach: count,
      lastUsedAt: at.nullable(),
    }),
    links: z.array(
      z.object({
        id,
        type: z.enum(['duplicate', 'contradicts', 'supersedes', 'superseded_by', 'cited_by']),
        path: z.string().optional(),
      }),
    ),
  })
  .openapi('Why');

export const BriefSchema = z
  .object({
    text: z.string().openapi({ description: 'What a session-start hook prints' }),
    tokens: count,
    budget: count,
    scope: z.array(z.string()),
    items: z.array(
      z.object({
        kind: z.enum(['decision', 'memory', 'file', 'skill']),
        id,
        confidence: z.number().optional(),
        verify: z.boolean().optional(),
      }),
    ),
    generatedAt: at,
    cached: z.boolean(),
  })
  .openapi('Brief');

export const BriefQuery = z
  .object({
    scope: z
      // One scope arrives as a string, several as an array.
      .preprocess(
        (value) => (typeof value === 'string' ? [value] : value),
        z.array(PathSchema).max(20),
      )
      .optional()
      .openapi({
        ...query('scope'),
        type: 'array',
        items: { type: 'string' },
        description: 'A folder path the brief is cut to. Repeat it for several',
      }),
    budget: z.coerce
      .number()
      .int()
      .min(200)
      .max(4000)
      .optional()
      .openapi({
        ...query('budget'),
        description: 'The most tokens the brief may hold. Default 1500',
      }),
  })
  .openapi('BriefQuery');

/** A confidence band: from `from` (inclusive) to `to` (exclusive, but 1 for the last). */
const confidenceBand = { from: z.number(), to: z.number() };
const BANDS =
  "The accuracy judge's labels on memories by the memory's confidence when judged, in four bands: below 0.3, 0.3 to 0.6, 0.6 to 0.75, 0.75 and up. A change has no confidence and is not counted";

/** One applied change of the digest, shared or the caller's own private one. */
const digestApplied = z.object({
  improvementId: id,
  path: z.string(),
  title: z.string(),
  at,
  version: z.number().int().nullable(),
  undo: z
    .union([
      z.object({ path: z.string(), version: z.number().int() }),
      z.object({ path: z.string(), delete: z.literal(true) }),
    ])
    .nullable()
    .openapi({
      description:
        'What undoes the change: { path, version } is what POST files/restore takes; { path, delete: true }, for a change that created the file, is DELETE nodes with that path. Null when the file has changed since: the undo would take that later change too',
    }),
  revertedAt: at.nullable(),
  revertReason: z.enum(REVERT_REASONS).nullable(),
});

export const DigestSchema = z
  .object({
    week: z.string(),
    from: at,
    to: at,
    applied: z.array(digestApplied),
    dropped: z.object({
      total: count,
      byReason: z.partialRecord(z.enum(DROP_REASONS), count),
      items: z.array(
        z.object({
          improvementId: id,
          path: z.string(),
          reason: z.enum(DROP_REASONS),
          at,
          proposedByKind: z.enum(['loop', 'agent', 'user']).openapi({
            description:
              'Who made the change: the loop, another agent (an AI client), or a person. A gate drops all three',
          }),
        }),
      ),
    }),
    deferred: z
      .object({ total: count, byReason: z.partialRecord(z.enum(DEFERRED_REASONS), count) })
      .optional()
      .openapi({
        description:
          'What the gates hold now, whatever the week, by why it waits: gate (not checked yet), uncalibrated (the verifier has no calibration yet), cap, endpoint, skill',
      }),
    merges: z.object({ count }).optional(),
    archives: z.object({ count }).optional(),
    contradictions: z
      .array(z.object({ memoryId: id, otherId: id, confidence: z.number() }))
      .optional(),
    mostUsed: z.array(z.object({ kind: itemKind, id, title: z.string(), uses: count })).optional(),
    accuracy: z
      .object({
        sampled: count,
        right: count,
        wrong: count,
        duplicate: count,
        stale: count,
        sensitive: count,
        byConfidence: z
          .array(z.object({ ...confidenceBand, sampled: count, right: count }))
          .openapi({ description: BANDS }),
      })
      .nullable()
      .optional(),
    private: z
      .object({
        applied: count,
        dropped: count,
        byReason: z.partialRecord(z.enum(DROP_REASONS), count),
        archived: count,
        merges: count,
        items: z.array(digestApplied),
      })
      .optional()
      .openapi({
        description:
          "The caller's own private changes of the week: counts, the dropped ones by reason, the merges on the caller's private memories, and the applied ones listed as applied lists them, each with its undo. Never another person's",
      }),
  })
  .openapi('Digest');

export const DigestQuery = z
  .object({
    week: z
      .string()
      .regex(/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/)
      .optional()
      .openapi({
        ...query('week'),
        description: 'An ISO week, YYYY-Www. Default the current week (UTC)',
      }),
  })
  .openapi('DigestQuery');

export const ExpertSchema = z
  .object({
    principalId: id,
    name: z.string(),
    kind: z.enum(['user', 'agent']),
    score: z.number(),
    files: count,
    memories: count,
    citations: count,
    edits: count,
  })
  .openapi('Expert');

export const ExpertsQuery = z
  .object({
    q: z.string().trim().min(1).max(200).openapi(query('q')),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .openapi({
        ...query('limit'),
        description: 'Default 5',
      }),
  })
  .openapi('ExpertsQuery');

export const FeedbackBody = z
  .object({ kind: itemKind, id, verdict: z.enum(['useful', 'wrong', 'not_relevant']) })
  .openapi('FeedbackBody');

export const ErasureSchema = z
  .object({
    id,
    state: z.enum(['queued', 'running', 'done', 'failed']),
    counts: z
      .object({
        memories: count,
        sources: count,
        forgotten: count,
        chunks: count,
        evidence: count,
        extractions: count,
        fileVersions: count,
        improvements: count,
        descriptions: count,
        skillVersions: count,
        messages: count,
      })
      .nullable()
      .openapi({
        description:
          'What the erasure changed, once it is done: rows deleted (memories, forgotten, chunks) and columns masked (sources, evidence quotes, extraction candidates, file versions, improvements, folder descriptions, folder map lines and the sentences of access rules, skill versions, and messages: what AI agents wrote to each other, the task lines, repositories and branches of their sessions, the branches of the files they changed, and what the message board says about their talks and jobs)',
      }),
    requestedAt: at,
    finishedAt: at.nullable(),
  })
  .openapi('Erasure');

export const ErasureBody = z
  .object({
    email: z.email().max(320).optional(),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (value) => (value.email === undefined) !== (value.name === undefined),
    'Give exactly one of email and name',
  )
  .openapi('ErasureBody');

export const QualitySchema = z
  .object({
    days: count,
    rates: z.object({
      hit: ratio,
      usedAfterRecall: ratio,
      correction: ratio,
      staleUse: ratio,
      revert: ratio,
      accuracy: ratio,
    }),
    junk: z.array(
      z.object({
        writerKind: z.string(),
        sourceKind: z.string().nullable(),
        numerator: count,
        denominator: count,
      }),
    ),
    byFolder: z.array(z.object({ path: z.string(), accuracy: ratio })),
    byConfidence: z
      .array(z.object({ ...confidenceBand, accuracy: ratio }))
      .openapi({ description: BANDS }),
  })
  .openapi('Quality');

export const QualityQuery = z
  .object({
    days: z.coerce
      .number()
      .int()
      .min(1)
      .max(90)
      .optional()
      .openapi({
        ...query('days'),
        description: 'Default 30',
      }),
  })
  .openapi('QualityQuery');

export const DeleteSourcesQuery = z
  .object({
    batch: z
      .string()
      .min(1)
      .max(500)
      .openapi({
        ...query('batch'),
        description: 'The batch reference one import run gave every source it saved',
      }),
  })
  .openapi('DeleteSourcesQuery');

export const DeletedSourcesSchema = z
  .object({
    sources: count,
    memories: count,
    remaining: count.openapi({
      description: `The sources of the batch this call left: one call deletes ${BATCH_LIMIT.toLocaleString('en-US')} at most. Call again until it is 0`,
    }),
  })
  .openapi('DeletedSources');
