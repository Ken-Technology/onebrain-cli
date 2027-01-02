import { createRoute, z } from '@hono/zod-openapi';
import {
  getLoopActivity,
  getLoopOverview,
  getLoopSettings,
  getLoopStatus,
  getLoopUsage,
  listLoopLocks,
  lockForLoop,
  putLoopSettings,
  runLoop,
  unlockForLoop,
} from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { PathQuery } from '../schemas/content.ts';
import {
  LoopActivityQuery,
  LoopDaySchema,
  LoopLockBody,
  LoopLockEntrySchema,
  LoopLockSchema,
  LoopOverviewSchema,
  LoopRunReportSchema,
  LoopSettingsBody,
  LoopSettingsSchema,
  LoopStatusSchema,
  LoopUsageDaySchema,
  LoopUsageQuery,
  RunLoopBody,
} from '../schemas/loop.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/**
 * The learning loop of a workspace: its settings, its status, a run, its locks and its usage, for
 * admins who are people only; and an overview and daily activity any member reads.
 */
export function loopRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/loop/settings'),
      operationId: 'getLoopSettings',
      security,
      request: { params: WorkspaceParams },
      responses: { 200: json(LoopSettingsSchema, "The loop's settings, never its key"), ...errors },
    }),
    async (c) => c.json(await getLoopSettings(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/loop/settings'),
      operationId: 'putLoopSettings',
      security,
      request: {
        params: WorkspaceParams,
        body: body(LoopSettingsBody, 'What to change; switching the loop on needs a monthly cap'),
      },
      responses: { 200: json(LoopSettingsSchema, 'The settings as saved'), ...errors },
    }),
    async (c) => c.json(await putLoopSettings(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/loop/status'),
      operationId: 'getLoopStatus',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(LoopStatusSchema, 'What the loop did this month, and why it waits'),
        ...errors,
      },
    }),
    async (c) => c.json(await getLoopStatus(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/loop/run'),
      operationId: 'runLoop',
      security,
      request: {
        params: WorkspaceParams,
        body: body(RunLoopBody, 'Optionally, the date to read old sources from'),
      },
      responses: {
        200: json(LoopRunReportSchema, 'The run was queued; GET loop/status says what it did'),
        ...errors,
      },
    }),
    async (c) => c.json(await runLoop(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/loop/locks'),
      operationId: 'lockForLoop',
      security,
      request: {
        params: WorkspaceParams,
        body: body(
          LoopLockBody,
          'The file or folder the loop keeps away from: no targets, no drafts, and its changes there not checked yet (pending or deferred) superseded at its next tick',
        ),
      },
      responses: { 200: json(LoopLockSchema, 'The lock, new or as it was'), ...errors },
    }),
    async (c) => c.json(await lockForLoop(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/loop/locks'),
      operationId: 'unlockForLoop',
      security,
      request: { params: WorkspaceParams, query: PathQuery },
      responses: { 204: { description: 'Unlocked' }, ...errors },
    }),
    async (c) => {
      await unlockForLoop(ctx, callerOf(c), c.req.valid('query'));
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/loop/overview'),
      operationId: 'getLoopOverview',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          LoopOverviewSchema,
          'What the loop is doing, counted over what the caller can read',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await getLoopOverview(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/loop/activity'),
      operationId: 'getLoopActivity',
      security,
      request: { params: WorkspaceParams, query: LoopActivityQuery },
      responses: {
        200: json(z.object({ data: z.array(LoopDaySchema) }), 'One entry per day, oldest first'),
        ...errors,
      },
    }),
    async (c) => c.json(await getLoopActivity(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/loop/locks'),
      operationId: 'listLoopLocks',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          z.object({ data: z.array(LoopLockEntrySchema) }),
          'Every path the loop keeps away from',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listLoopLocks(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/loop/usage'),
      operationId: 'getLoopUsage',
      security,
      request: { params: WorkspaceParams, query: LoopUsageQuery },
      responses: {
        200: json(
          z.object({ data: z.array(LoopUsageDaySchema) }),
          'Pages read and cost per day and job kind',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await getLoopUsage(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  return router;
}
