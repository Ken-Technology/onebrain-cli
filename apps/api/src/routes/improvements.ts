import { createRoute, z } from '@hono/zod-openapi';
import {
  acceptImprovement,
  dismissImprovement,
  getImprovement,
  listImprovements,
} from '@onebrain/domain';
import { ErrorSchema, IdParams, orNull, WorkspaceParams } from '../schemas/common.ts';
import {
  AcceptImprovementBody,
  DismissImprovementBody,
  FileSchema,
  ImprovementDetailSchema,
  ImprovementSchema,
  ListImprovementsQuery,
} from '../schemas/content.ts';
import {
  type AppDeps,
  body,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  tooLarge,
  ws,
} from './shared.ts';

/** Improvements: proposed edits waiting for review. */
export function improvementsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/improvements'),
      operationId: 'listImprovements',
      security,
      request: { params: WorkspaceParams, query: ListImprovementsQuery },
      responses: {
        200: json(
          z.object({
            data: z.array(ImprovementSchema),
            nextCursor: z.string().nullable().optional(),
          }),
          'The improvements',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listImprovements(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/improvements/{id}'),
      operationId: 'getImprovement',
      security,
      request: { params: IdParams },
      responses: {
        200: json(ImprovementDetailSchema, 'The improvement with the proposed and current body'),
        ...errors,
      },
    }),
    async (c) => {
      const detail = await getImprovement(ctx, callerOf(c), { id: c.req.valid('param').id });
      return c.json(detail, 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/improvements/{id}/accept'),
      operationId: 'acceptImprovement',
      security,
      request: {
        params: IdParams,
        body: body(AcceptImprovementBody, 'Optionally, the body as edited by the reviewer'),
      },
      responses: {
        200: json(
          z.object({ improvement: ImprovementSchema, file: orNull(FileSchema) }),
          'The improvement and the file at its new version. file is null when accepting a private proposal only shared it for review',
        ),
        ...errors,
        403: json(
          ErrorSchema,
          'The caller may not accept it (forbidden): error.reason own_proposal when they asked for this review, not_reviewer when the folder has reviewers and they are not one',
        ),
        409: json(
          ErrorSchema,
          'The file changed after the proposal (conflict; error.currentVersion has its version), the improvement was decided while this ran (conflict), or a memory it rests on was corrected or forgotten (outdated) or is hidden from a reader of the file (evidence_restricted)',
        ),
        ...tooLarge,
        ...limited,
      },
    }),
    async (c) => {
      const input = { id: c.req.valid('param').id, ...c.req.valid('json') };
      return c.json(await acceptImprovement(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/improvements/{id}/dismiss'),
      operationId: 'dismissImprovement',
      security,
      request: { params: IdParams, body: body(DismissImprovementBody, 'Optionally, why') },
      responses: {
        200: json(ImprovementSchema, 'The dismissed improvement'),
        ...errors,
        403: json(
          ErrorSchema,
          'The caller may not dismiss it (forbidden): error.reason not_reviewer when the folder has reviewers and they are neither one, an admin, nor the person who asked',
        ),
        409: json(ErrorSchema, 'The improvement was decided while this ran (conflict)'),
        ...limited,
      },
    }),
    async (c) => {
      const input = { id: c.req.valid('param').id, ...c.req.valid('json') };
      return c.json(await dismissImprovement(ctx, callerOf(c), input), 200);
    },
  );

  return router;
}
