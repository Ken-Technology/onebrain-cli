import { createRoute } from '@hono/zod-openapi';
import { folderMapStats, getFolderMap, putFolderMap, refreshFolderMap } from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import {
  FolderMapBody,
  FolderMapRefreshSchema,
  FolderMapSchema,
  FolderMapStatsQuery,
  FolderMapStatsSchema,
} from '../schemas/settings.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/**
 * The folder map (DEV-20545): where a workspace's new memories go. Anyone with the read scope
 * reads it, agents included (the MCP tool `folder_map` is the same read); a person who is a
 * workspace admin writes it and asks for a refresh of its profiles and tuning.
 */
export function folderMapRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/folder-map'),
      operationId: 'getFolderMap',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          FolderMapSchema,
          "The workspace's folder map: the landing folder, what goes in each folder, and what the last tuning of the similarity step found",
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await getFolderMap(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/folder-map'),
      operationId: 'putFolderMap',
      security,
      request: {
        params: WorkspaceParams,
        body: body(
          FolderMapBody,
          'The whole map, replacing the one the workspace had. Admins who are people only',
        ),
      },
      responses: {
        200: json(
          FolderMapSchema,
          'The map as saved. Similarity routing is off until the worker tuned it on the map as it is now',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await putFolderMap(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/folder-map/refresh'),
      operationId: 'refreshFolderMap',
      security,
      request: { params: WorkspaceParams },
      responses: {
        202: json(
          FolderMapRefreshSchema,
          "Queued: the worker refreshes the folders' profiles and tunes the similarity step. GET folder-map shows the result. While a run waits or runs, nothing more is queued (queued: false). Admins who are people only",
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await refreshFolderMap(ctx, callerOf(c)), 202),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/folder-map/stats'),
      operationId: 'getFolderMapStats',
      security,
      request: { params: WorkspaceParams, query: FolderMapStatsQuery },
      responses: {
        200: json(
          FolderMapStatsSchema,
          'How the router took the new memories since a time: counts by route, why one stayed, and folder. Admins who are people only',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await folderMapStats(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  return router;
}
