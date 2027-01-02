import { createRoute } from '@hono/zod-openapi';
import { createOrganization, createWorkspace } from '@onebrain/domain';
import {
  CreateOrganizationBody,
  CreateWorkspaceBody,
  OrganizationParams,
  OrganizationSchema,
  WorkspaceSchema,
} from '../schemas/admin.ts';
import { type AppDeps, body, errors, json, newRouter, security } from './shared.ts';

/** Organizations, and the workspaces created in them. */
export function organizationsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/organizations',
      operationId: 'createOrganization',
      security,
      request: { body: body(CreateOrganizationBody, 'The organization name') },
      responses: { 201: json(OrganizationSchema, 'The new organization'), ...errors },
    }),
    async (c) => c.json(await createOrganization(ctx, c.get('who'), c.req.valid('json')), 201),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/organizations/{organization}/workspaces',
      operationId: 'createWorkspace',
      security,
      request: {
        params: OrganizationParams,
        body: body(CreateWorkspaceBody, 'The workspace name and slug'),
      },
      responses: { 201: json(WorkspaceSchema, 'The new workspace'), ...errors },
    }),
    async (c) =>
      c.json(
        await createWorkspace(ctx, c.get('who'), {
          organization: c.req.valid('param').organization,
          ...c.req.valid('json'),
        }),
        201,
      ),
  );

  return router;
}
