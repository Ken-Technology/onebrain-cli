import { createRoute } from '@hono/zod-openapi';
import { getBrief } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { BriefQuery, BriefSchema } from '../schemas/stier.ts';
import { type AppDeps, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** The brief: what an agent should know before it starts. */
export function contextRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/context'),
      operationId: 'getContext',
      description:
        'What the caller should know before it starts work: recent decisions, the most used knowledge and the skills of the scope, cut to the token budget. Only what the caller may read.',
      security,
      request: { params: WorkspaceParams, query: BriefQuery },
      responses: { 200: json(BriefSchema, 'The brief'), ...errors },
    }),
    async (c) => c.json(await getBrief(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  return router;
}
