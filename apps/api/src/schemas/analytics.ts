// The analytics shapes of Stage 3 (web 61): totals, file and skill activity, the people table.
// Every number comes from the activity rollup, never from the audit log itself.
import { z } from '@hono/zod-openapi';
import { PathSchema, RefSchema } from './common.ts';

const at = z.iso.datetime();
const day = z.iso.date(); // a UTC day, YYYY-MM-DD
const count = z.number().int();
const query = (name: string) => ({ param: { name, in: 'query' as const } });
const limit = z.coerce.number().int().min(1).max(100).optional(); // the domain defaults it to 20

// A query value is text. Only the three windows become a number: anything else stays what it
// was and fails. The type and the values are named, because the generator cannot read them
// through a preprocess.
const days = z
  .preprocess(
    (value) => (value === '7' || value === '30' || value === '90' ? Number(value) : value),
    z.union([z.literal(7), z.literal(30), z.literal(90)]),
  )
  .optional()
  .openapi({
    ...query('days'),
    type: 'integer',
    enum: [7, 30, 90],
    description: 'The window: that many UTC days, ending today. 30 when left out',
  });

// 'desktop' is the Mac app (X-OneBrain-Via: desktop); 'unknown' is the loop's own reads and what was
// recorded before channels were.
export const ChannelSchema = z.enum(['rest', 'mcp', 'cli', 'desktop', 'unknown']);

export const AnalyticsOverviewSchema = z
  .object({
    from: day.openapi({ description: 'The first UTC day of the window' }),
    to: day.openapi({ description: 'The last UTC day of the window, inclusive' }),
    totals: z.object({
      searches: count,
      emptySearches: count.openapi({ description: 'Searches that found nothing' }),
      fileReads: count,
      skillReads: count,
      memoriesSaved: count,
      accepted: count,
      dismissed: count,
      activePeople: count,
    }),
    byDay: z.array(
      z.object({
        day,
        searches: count,
        fileReads: count,
        skillReads: count,
        memoriesSaved: count,
      }),
    ),
    byChannel: z.array(
      z.object({ via: ChannelSchema, searches: count, fileReads: count, skillReads: count }),
    ),
    loop: z
      .object({ proposed: count, accepted: count, dismissed: count })
      .openapi({ description: 'Improvements proposed and decided in the window' }),
    complete: z.boolean().openapi({
      description: 'false while older activity is still being counted: the numbers can still grow',
    }),
  })
  .openapi('AnalyticsOverview');

const people = z
  .array(z.object({ person: RefSchema, reads: count, lastReadAt: at }))
  .nullable()
  .openapi({
    description: 'Who read it, most reads first. null unless the caller is a workspace admin',
  });

export const FileActivityRowSchema = z
  .object({
    node: z.object({ id: z.uuid(), path: z.string(), name: z.string() }),
    reads: count,
    readers: count.openapi({ description: 'How many different people and agents read it' }),
    lastReadAt: at,
  })
  .openapi('FileActivityRow');

export const FileActivitySchema = z
  .object({
    reads: count,
    readers: count,
    lastReadAt: at.nullable(),
    byDay: z.array(z.object({ day, reads: count })),
    people,
  })
  .openapi('FileActivity');

export const ReviewStatsSchema = z
  .object({
    files: count.openapi({ description: 'Files the caller can read, at or under the folder' }),
    pastDue: count.openapi({ description: 'Their review date is before today' }),
    dueSoon: count.openapi({ description: 'Their review date is within 14 days' }),
    noDate: count,
    reviewed30: count.openapi({ description: 'Marked reviewed in the last 30 days' }),
  })
  .openapi('ReviewStats');

export const PersonActivitySchema = z
  .object({
    person: RefSchema,
    kind: z.enum(['user', 'agent']),
    searches: count,
    fileReads: count,
    skillReads: count,
    memoriesSaved: count,
    accepted: count.openapi({ description: 'Improvements this person accepted' }),
    lastActiveAt: at.nullable(),
  })
  .openapi('PersonActivity');

export const SkillActivityRowSchema = z
  .object({ name: z.string(), path: z.string(), reads: count, readers: count, lastReadAt: at })
  .openapi('SkillActivityRow');

export const SkillActivitySchema = z
  .object({
    reads: count,
    readers: count,
    byDay: z.array(
      z.object({ day, rest: count, mcp: count, cli: count, desktop: count, unknown: count }),
    ),
    people,
  })
  .openapi('SkillActivity');

export const AnalyticsQuery = z.object({ days }).openapi('AnalyticsQuery');

export const FileActivityListQuery = z
  .object({
    days,
    folder: PathSchema.optional().openapi({
      ...query('folder'),
      description: 'Only files at or under this folder',
    }),
    limit: limit.openapi(query('limit')),
  })
  .openapi('FileActivityListQuery');

export const FileActivityQuery = z
  .object({ path: PathSchema.openapi(query('path')), days })
  .openapi('FileActivityQuery');

export const ReviewStatsQuery = z
  .object({
    folder: PathSchema.optional().openapi({
      ...query('folder'),
      description: 'Only files at or under this folder',
    }),
  })
  .openapi('ReviewStatsQuery');

export const SkillActivityListQuery = z
  .object({ days, limit: limit.openapi(query('limit')) })
  .openapi('SkillActivityListQuery');
