import { createRoute, z } from '@hono/zod-openapi';
import { listBoardPeople } from '@onebrain/domain';
import { BoardApprovalSchema } from '../schemas/admin.ts';
import { WorkspaceParams } from '../schemas/common.ts';
import { type AppDeps, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Who may act on the board of a workspace. An admin approves each on the admin page: no route does. */
export function boardPeopleRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/board-people'),
      operationId: 'listBoardPeople',
      description:
        "The members an admin approved to act on the workspace's board, by email. For the board, with the key of an agent that belongs to the workspace, whatever its scopes, also while it is paused. And for a person who is a workspace admin. 403 for the key of a person's agent, an editor and a viewer.",
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(z.object({ data: z.array(BoardApprovalSchema) }), 'The approved members'),
        ...errors,
      },
    }),
    async (c) => c.json(await listBoardPeople(ctx, callerOf(c)), 200),
  );

  return router;
}
