import { createRoute, z } from '@hono/zod-openapi';
import {
  DomainError,
  deleteWorkspace,
  EXPORT_RETRY_SECONDS,
  exportWorkspace,
  getWorkspace,
  MAX_EXPORTS,
  revokeWorkspaceKey,
  updateWorkspace,
} from '@onebrain/domain';
import { UpdateWorkspaceBody, WorkspaceDetailSchema, WorkspaceSchema } from '../schemas/admin.ts';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Revoke the workspace key, export everything the caller can read, read, change or delete the workspace. */
export function lifecycleRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/key/revoke'),
      operationId: 'revokeWorkspaceKey',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(z.object({ state: z.literal('revoked') }), 'The workspace key is revoked'),
        ...errors,
      },
    }),
    async (c) => c.json(await revokeWorkspaceKey(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/export'),
      operationId: 'exportWorkspace',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: {
          description: 'Everything the caller can read, as a zip',
          content: { 'application/zip': { schema: z.string().openapi({ format: 'binary' }) } },
        },
        ...errors,
        429: {
          ...json(
            ErrorSchema,
            `${MAX_EXPORTS} exports already run on this server (too_many_requests); try again after Retry-After`,
          ),
          headers: z.object({
            'Retry-After': z.string().openapi({ description: 'Seconds to wait', example: '30' }),
          }),
        },
      },
    }),
    async (c) => {
      // Streamed as it is built: a large workspace never sits in memory whole.
      const zip = await exportWorkspace(ctx, callerOf(c)).catch((error: unknown) => {
        // Too many exports run in this process: the error handler answers 429, this says when to retry.
        if (error instanceof DomainError && error.code === 'too_many_requests') {
          c.header('Retry-After', String(EXPORT_RETRY_SECONDS));
        }
        throw error;
      });
      return new Response(zip.stream, {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zip.filename}"`,
        },
      });
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws(),
      operationId: 'getWorkspace',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(WorkspaceDetailSchema, "The workspace and the caller's role in it"),
        ...errors,
      },
    }),
    async (c) => c.json(await getWorkspace(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: ws(),
      operationId: 'updateWorkspace',
      security,
      request: {
        params: WorkspaceParams,
        body: body(UpdateWorkspaceBody, "The workspace's settings"),
      },
      responses: { 200: json(WorkspaceSchema, 'The workspace'), ...errors },
    }),
    async (c) => c.json(await updateWorkspace(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws(),
      operationId: 'deleteWorkspace',
      description:
        'Deletes the workspace and everything in it. A workspace admin who is a person, never an agent. Answers 202 at once: the workspace key is revoked, so its content can no longer be read or written (423 key_revoked), it leaves /v1/me and PUT /v1/me/workspace answers 404 for it, and the server removes it within minutes. Its slug is free from the request on: a new workspace may take it, and the slug then names the new workspace for its members. GET /v1/workspaces/{workspace} answers 404 once it is gone. Asking again before then answers 202 again, and starts a deletion only when none is queued or running. A deletion that fails is started again by the server on its own, 15 minutes after the request and then less and less often.',
      security,
      request: { params: WorkspaceParams },
      responses: {
        202: json(
          z.object({ state: z.literal('deleting') }),
          'Accepted: the workspace is being deleted',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await deleteWorkspace(ctx, callerOf(c)), 202),
  );

  return router;
}
