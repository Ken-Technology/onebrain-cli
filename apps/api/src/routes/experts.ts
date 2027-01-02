import { createRoute, z } from '@hono/zod-openapi';
import { findExperts } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { ExpertSchema, ExpertsQuery } from '../schemas/stier.ts';
import { type AppDeps, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Who knows what. */
export function expertsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/experts'),
      operationId: 'findExperts',
      description:
        'The people and agents who wrote, edited or were cited most on a topic, counted over what the caller may read.',
      security,
      request: { params: WorkspaceParams, query: ExpertsQuery },
      responses: { 200: json(z.object({ data: z.array(ExpertSchema) }), 'Best first'), ...errors },
    }),
    async (c) => c.json({ data: await findExperts(ctx, callerOf(c), c.req.valid('query')) }, 200),
  );

  return router;
}
