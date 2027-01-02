import { createRoute } from '@hono/zod-openapi';
import { getErasure, requestErasure } from '@onebrain/domain';
import { IdParams, WorkspaceParams } from '../schemas/common.ts';
import { ErasureBody, ErasureSchema } from '../schemas/stier.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Erasing a person from the workspace. */
export function erasureRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/erasure'),
      operationId: 'requestErasure',
      description:
        'Queues the erasure of a person, named by email or by name, from every memory, source and file version. A workspace admin who is a person, never an agent.',
      security,
      request: { params: WorkspaceParams, body: body(ErasureBody, 'The email or the name') },
      responses: { 202: json(ErasureSchema, 'Queued'), ...errors },
    }),
    async (c) => c.json(await requestErasure(ctx, callerOf(c), c.req.valid('json')), 202),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/erasure/{id}'),
      operationId: 'getErasure',
      security,
      request: { params: IdParams },
      responses: {
        200: json(ErasureSchema, 'Its state, and the counts once it is done'),
        ...errors,
      },
    }),
    async (c) => c.json(await getErasure(ctx, callerOf(c), c.req.valid('param').id), 200),
  );

  return router;
}
