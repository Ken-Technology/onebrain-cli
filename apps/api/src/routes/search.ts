import { createRoute, z } from '@hono/zod-openapi';
import { search } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { SearchBody, SearchResultSchema } from '../schemas/content.ts';
import {
  type AppDeps,
  body,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

/** Search across files, skills and memories. */
export function searchRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/search'),
      operationId: 'search',
      security,
      request: { params: WorkspaceParams, body: body(SearchBody, 'The query and its filters') },
      responses: {
        200: json(
          z.object({
            data: z.array(SearchResultSchema),
            vector: z.boolean(),
            workspace: z.string(),
          }),
          'The best matches; vector is false when only full-text search ran',
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      const input = { ...c.req.valid('json'), signal: c.req.raw.signal };
      return c.json(await search(ctx, callerOf(c), input), 200);
    },
  );

  return router;
}
