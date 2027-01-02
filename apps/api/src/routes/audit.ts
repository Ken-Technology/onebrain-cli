import { createRoute, z } from '@hono/zod-openapi';
import { AnchorFileError, listAudit, verifyAudit } from '@onebrain/domain';
import { AuditEventSchema, AuditVerificationSchema, ListAuditQuery } from '../schemas/admin.ts';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import { type AppDeps, callerOf, errors, fail, json, newRouter, security, ws } from './shared.ts';

/** The audit log and its hash chain. */
export function auditRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/audit'),
      operationId: 'listAudit',
      security,
      request: { params: WorkspaceParams, query: ListAuditQuery },
      responses: {
        200: json(
          z.object({ data: z.array(AuditEventSchema), nextCursor: z.string().nullable() }),
          'Audit events, newest first',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listAudit(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/audit/verify'),
      operationId: 'verifyAudit',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          AuditVerificationSchema,
          'ok, or broken with the sequence number of the break and its reason; anchors says what the daily anchors covered',
        ),
        ...errors,
        409: json(
          ErrorSchema,
          'Another audit check of this workspace is running (conflict); try again once it ends',
        ),
        500: json(
          ErrorSchema,
          'The audit anchors could not be read, or hold a line that is not an anchor, or hold an object the daily job could not have written',
        ),
      },
    }),
    async (c) => {
      try {
        return c.json(await verifyAudit(ctx, callerOf(c)), 200);
      } catch (error) {
        // An anchor file that exists and is damaged is never a silent ok. The message names no path.
        if (error instanceof AnchorFileError)
          return c.json(fail('internal_error', error.message), 500);
        throw error;
      }
    },
  );

  return router;
}
