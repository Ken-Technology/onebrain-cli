import { createRoute } from '@hono/zod-openapi';
import { getEmbeddingSettings, putEmbeddingSettings } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import { EmbeddingSettingsBody, EmbeddingSettingsSchema } from '../schemas/settings.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Workspace settings: the embedding provider. Admins who are people only. */
export function settingsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/settings/embeddings'),
      operationId: 'getEmbeddingSettings',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(EmbeddingSettingsSchema, 'The embedding provider of the workspace'),
        ...errors,
      },
    }),
    async (c) => c.json(await getEmbeddingSettings(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/settings/embeddings'),
      operationId: 'putEmbeddingSettings',
      security,
      request: {
        params: WorkspaceParams,
        body: body(EmbeddingSettingsBody, 'local, or remote with an endpoint, a model and a key'),
      },
      responses: {
        200: json(
          EmbeddingSettingsSchema,
          'The setting as saved; reindexing is true until the re-embed ends',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await putEmbeddingSettings(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  return router;
}
