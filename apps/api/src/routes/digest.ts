import { createRoute } from '@hono/zod-openapi';
import { getDigest } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { DigestQuery, DigestSchema } from '../schemas/stier.ts';
import { type AppDeps, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** The weekly digest: what the loop changed by itself. */
export function digestRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/digest'),
      operationId: 'getDigest',
      description:
        'What One Brain applied and dropped by itself in one ISO week, each applied change with what undoes it. Only changes to files the caller may read.',
      security,
      request: { params: WorkspaceParams, query: DigestQuery },
      responses: { 200: json(DigestSchema, 'The week'), ...errors },
    }),
    async (c) => c.json(await getDigest(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  return router;
}
