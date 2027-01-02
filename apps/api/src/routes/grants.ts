import { createRoute, z } from '@hono/zod-openapi';
import { deleteGrant, listGrants, putGrant } from '@onebrain/domain';
import { DeleteGrantQuery, GrantSchema, GrantsQuery, PutGrantBody } from '../schemas/admin.ts';
import { WorkspaceParams } from '../schemas/common.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Who may do what on a path. */
export function grantsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/grants'),
      operationId: 'listGrants',
      security,
      request: { params: WorkspaceParams, query: GrantsQuery },
      responses: {
        200: json(
          z.object({ data: z.array(GrantSchema) }),
          'The grants on the path and above it, or the grants to one principal or group',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listGrants(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/grants'),
      operationId: 'putGrant',
      security,
      request: {
        params: WorkspaceParams,
        body: body(PutGrantBody, 'The path, one grantee and the role'),
      },
      responses: { 200: json(GrantSchema, 'The grant'), ...errors },
    }),
    async (c) => c.json(await putGrant(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/grants'),
      operationId: 'deleteGrant',
      security,
      request: { params: WorkspaceParams, query: DeleteGrantQuery },
      responses: { 204: { description: 'Removed' }, ...errors },
    }),
    async (c) => {
      await deleteGrant(ctx, callerOf(c), c.req.valid('query'));
      return c.body(null, 204);
    },
  );

  return router;
}
