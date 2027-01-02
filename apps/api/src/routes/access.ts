import { createRoute, z } from '@hono/zod-openapi';
import {
  deleteReviewer,
  explainAccessFor,
  listAccessHistory,
  listReaders,
  listReviewers,
  putReviewer,
} from '@onebrain/domain';
import {
  AccessEventSchema,
  AccessExplanationSchema,
  AccessHistoryQuery,
  ExplainAccessQuery,
  ReaderSchema,
  ReadersQuery,
} from '../schemas/access.ts';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import {
  DeleteReviewerQuery,
  PathQuery,
  PutReviewerBody,
  ReviewerSchema,
} from '../schemas/content.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/**
 * Why someone can or cannot read or write a path, who reads it, who changed that, and who
 * reviews a folder.
 */
export function accessRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/access/explain'),
      operationId: 'explainAccess',
      security,
      request: { params: WorkspaceParams, query: ExplainAccessQuery },
      responses: {
        200: json(AccessExplanationSchema, 'The rule that decided, and what would change it'),
        ...errors,
      },
    }),
    async (c) => {
      const { who, path, for: action } = c.req.valid('query');
      return c.json(await explainAccessFor(ctx, callerOf(c), { who, path, action }), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/readers'),
      operationId: 'listReaders',
      security,
      request: { params: WorkspaceParams, query: ReadersQuery },
      responses: {
        200: json(
          z.object({ count: z.number().int(), data: z.array(ReaderSchema) }),
          'Who can read the path. Level and reasons only for a caller who manages it',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listReaders(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/access/history'),
      operationId: 'listAccessHistory',
      security,
      request: { params: WorkspaceParams, query: AccessHistoryQuery },
      responses: {
        200: json(
          z.object({ data: z.array(AccessEventSchema), nextCursor: z.string().nullable() }),
          'Who gave and took access on the path, and named and removed its reviewers, newest first',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listAccessHistory(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/reviewers'),
      operationId: 'listReviewers',
      security,
      request: { params: WorkspaceParams, query: PathQuery },
      responses: {
        200: json(
          z.object({ data: z.array(ReviewerSchema), inheritedFrom: z.string().nullable() }),
          'The reviewers that count for the path: those of the nearest folder at or above it that has any. inheritedFrom is that folder when it is not the path itself',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listReviewers(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/reviewers'),
      operationId: 'putReviewer',
      description:
        'Makes a person or a group a reviewer of a folder. With reviewers, only they (and a workspace admin who can write there) accept improvements under it. A person who manages the folder only.',
      security,
      request: {
        params: WorkspaceParams,
        body: body(PutReviewerBody, 'The folder, and a person or a group'),
      },
      responses: {
        200: json(ReviewerSchema, 'The reviewer'),
        ...errors,
        409: json(
          ErrorSchema,
          'That person or group cannot write in the folder, so they could not accept (conflict; error.reason cannot_write)',
        ),
      },
    }),
    async (c) => c.json(await putReviewer(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/reviewers'),
      operationId: 'deleteReviewer',
      security,
      request: { params: WorkspaceParams, query: DeleteReviewerQuery },
      responses: { 204: { description: 'Removed' }, ...errors },
    }),
    async (c) => {
      await deleteReviewer(ctx, callerOf(c), c.req.valid('query'));
      return c.body(null, 204);
    },
  );

  return router;
}
