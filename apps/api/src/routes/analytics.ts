import { createRoute, z } from '@hono/zod-openapi';
import {
  getAnalyticsOverview,
  getFileActivity,
  getQuality,
  getReviewStats,
  getSkillActivity,
  listFileActivity,
  listPeopleActivity,
  listSkillActivity,
} from '@onebrain/domain';
import {
  AnalyticsOverviewSchema,
  AnalyticsQuery,
  FileActivityListQuery,
  FileActivityQuery,
  FileActivityRowSchema,
  FileActivitySchema,
  PersonActivitySchema,
  ReviewStatsQuery,
  ReviewStatsSchema,
  SkillActivityListQuery,
  SkillActivityRowSchema,
  SkillActivitySchema,
} from '../schemas/analytics.ts';
import { WorkspaceParams } from '../schemas/common.ts';
import { SkillParams } from '../schemas/content.ts';
import { QualityQuery, QualitySchema } from '../schemas/stier.ts';
import {
  type AppDeps,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

/**
 * Analytics: how the workspace is used, by day, channel, file, skill and person. All reads, all
 * from the activity rollup. A name beside a count is for workspace admins only.
 */
export function analyticsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/overview'),
      operationId: 'getAnalyticsOverview',
      description:
        "The workspace's totals for the window, by day and by channel, for every member. A read of a private file counts in the totals and is never tied to the file. No search text is stored, so none is shown.",
      security,
      request: { params: WorkspaceParams, query: AnalyticsQuery },
      responses: {
        200: json(AnalyticsOverviewSchema, 'The totals, by day and by channel'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await getAnalyticsOverview(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/files'),
      operationId: 'listFileActivity',
      description:
        'The most read files in the window, among the files the caller can read. A private file is never listed. 404 for a folder the caller cannot read.',
      security,
      request: { params: WorkspaceParams, query: FileActivityListQuery },
      responses: {
        200: json(z.object({ data: z.array(FileActivityRowSchema) }), 'The files, most read first'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await listFileActivity(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/file'),
      operationId: 'getFileActivity',
      description:
        'The reads of one file in the window, by day. people, who read it, is for a workspace admin only and null for everyone else. 404 for a file the caller cannot read.',
      security,
      request: { params: WorkspaceParams, query: FileActivityQuery },
      responses: {
        200: json(FileActivitySchema, "The file's reads"),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await getFileActivity(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/review'),
      operationId: 'getReviewStats',
      description:
        'How many of the files the caller can read are past their review date, within 14 days of it, or without one, and how many were marked reviewed in the last 30 days. 404 for a folder the caller cannot read.',
      security,
      request: { params: WorkspaceParams, query: ReviewStatsQuery },
      responses: {
        200: json(ReviewStatsSchema, 'The counts'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await getReviewStats(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/people'),
      operationId: 'listPeopleActivity',
      description:
        'What each person and agent did in the window. A workspace admin gets every row; anyone else gets their own row only.',
      security,
      request: { params: WorkspaceParams, query: AnalyticsQuery },
      responses: {
        200: json(z.object({ data: z.array(PersonActivitySchema) }), 'The rows, most active first'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await listPeopleActivity(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/skills'),
      operationId: 'listSkillActivity',
      description: 'The most read skills in the window, among the skills the caller can read.',
      security,
      request: { params: WorkspaceParams, query: SkillActivityListQuery },
      responses: {
        200: json(
          z.object({ data: z.array(SkillActivityRowSchema) }),
          'The skills, most read first',
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await listSkillActivity(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/skills/{name}'),
      operationId: 'getSkillActivity',
      description:
        'The reads of one skill in the window, by day and channel. people, who read it, is for a workspace admin only and null for everyone else. 404 for a skill the caller cannot read.',
      security,
      request: { params: SkillParams, query: AnalyticsQuery },
      responses: {
        200: json(SkillActivitySchema, "The skill's reads"),
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      const input = { name: c.req.valid('param').name, ...c.req.valid('query') };
      return c.json(await getSkillActivity(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/analytics/quality'),
      operationId: 'getQuality',
      description:
        'How good the memory is, measured: hit rate, use after recall, corrections, stale use, reverts and sampled accuracy, with junk by writer and accuracy by folder.',
      security,
      request: { params: WorkspaceParams, query: QualityQuery },
      responses: { 200: json(QualitySchema, 'The rates of the window'), ...errors, ...limited },
    }),
    async (c) => c.json(await getQuality(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  return router;
}
