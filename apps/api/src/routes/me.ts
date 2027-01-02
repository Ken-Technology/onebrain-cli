import { createRoute } from '@hono/zod-openapi';
import { getMe, setCurrentWorkspace, updateMe } from '@onebrain/domain';
import { MeSchema, SetCurrentWorkspaceBody, UpdateMeBody } from '../schemas/admin.ts';
import { type AppDeps, body, errors, json, newRouter, security } from './shared.ts';

/** Who the caller is, their own profile, and their current workspace. */
export function meRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: '/v1/me',
      operationId: 'getMe',
      security,
      responses: {
        200: json(MeSchema, 'The caller, who it acts for, and its workspaces'),
        ...errors,
      },
    }),
    async (c) => c.json(await getMe(ctx, c.get('who')), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: '/v1/me/workspace',
      operationId: 'setCurrentWorkspace',
      security,
      request: { body: body(SetCurrentWorkspaceBody, 'The slug of the workspace to switch to') },
      responses: { 200: json(MeSchema, 'The caller, with the new current workspace'), ...errors },
    }),
    async (c) => c.json(await setCurrentWorkspace(ctx, c.get('who'), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: '/v1/me',
      operationId: 'updateMe',
      security,
      request: { body: body(UpdateMeBody, 'What to change of the caller') },
      responses: { 200: json(MeSchema, 'The caller, as changed'), ...errors },
    }),
    async (c) => c.json(await updateMe(ctx, c.get('who'), c.req.valid('json')), 200),
  );

  return router;
}
