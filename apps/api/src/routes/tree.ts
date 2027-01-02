import { createRoute, z } from '@hono/zod-openapi';
import {
  createFolder,
  deleteNode,
  getGraph,
  getNodeMeta,
  listDeleted,
  listGraphMemories,
  listTags,
  listTree,
  markReviewed,
  moveNode,
  restoreNode,
  updateFolder,
  updateNodeMeta,
} from '@onebrain/domain';
import { ErrorSchema, orNull, WorkspaceParams } from '../schemas/common.ts';
import {
  CreateFolderBody,
  DeletedNodeSchema,
  GraphMemoriesQuery,
  GraphQuery,
  GraphSchema,
  ListDeletedQuery,
  MarkReviewedBody,
  MemorySchema,
  MoveNodeBody,
  NodeMetaDetailSchema,
  NodeSchema,
  PathQuery,
  RestoreNodeBody,
  TreeQuery,
  UpdateFolderBody,
  UpdateNodeMetaBody,
} from '../schemas/content.ts';
import {
  type AppDeps,
  body,
  callerOf,
  errors,
  json,
  keyCheckedCaller,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

/** The folder tree: list, folders, move and delete, what was deleted and its restore, tags, node meta, and the graph. */
export function treeRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/tree'),
      operationId: 'listTree',
      security,
      request: { params: WorkspaceParams, query: TreeQuery },
      responses: {
        200: json(
          z.object({
            node: orNull(NodeSchema),
            children: z.array(NodeSchema),
            nextCursor: z.string().nullable().optional(),
            countingMemories: z.boolean().optional().openapi({
              description:
                "With counts: true while the workspace's first count of the memories it held before counts existed is running, so every memoryCount may read low, even 0",
            }),
          }),
          'The node at the path (null at the root) and its children',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listTree(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/folders'),
      operationId: 'createFolder',
      security,
      request: { params: WorkspaceParams, body: body(CreateFolderBody, 'The new folder') },
      responses: { 201: json(NodeSchema, 'The new folder'), ...errors, ...limited },
    }),
    async (c) =>
      c.json(await createFolder(ctx, await keyCheckedCaller(ctx, c), c.req.valid('json')), 201),
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: ws('/folders'),
      operationId: 'updateFolder',
      security,
      request: {
        params: WorkspaceParams,
        body: body(UpdateFolderBody, "The folder's new access or write policy"),
      },
      responses: { 200: json(NodeSchema, 'The folder'), ...errors, ...limited },
    }),
    async (c) =>
      c.json(await updateFolder(ctx, await keyCheckedCaller(ctx, c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/nodes'),
      operationId: 'deleteNode',
      security,
      request: { params: WorkspaceParams, query: PathQuery },
      responses: {
        204: { description: 'Deleted, with everything under it' },
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      await deleteNode(ctx, await keyCheckedCaller(ctx, c), c.req.valid('query'));
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/nodes/move'),
      operationId: 'moveNode',
      security,
      request: { params: WorkspaceParams, body: body(MoveNodeBody, 'The node and its new path') },
      responses: {
        200: json(
          z.object({ node: NodeSchema, moved: z.number().int() }),
          'The node at its new path, and how many nodes moved with it',
        ),
        ...errors,
        409: json(
          ErrorSchema,
          'The target exists, or the move is too large to do in one request (conflict)',
        ),
        ...limited,
      },
    }),
    // Key-checked here like the folder writes above: the move tasks never check the workspace key.
    async (c) =>
      c.json(await moveNode(ctx, await keyCheckedCaller(ctx, c), c.req.valid('json')), 200),
  );

  // From here on no route checks the workspace key: each domain function does, in its own transaction.
  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/deleted'),
      operationId: 'listDeleted',
      description:
        'What was deleted in the last 30 days and the caller may restore: one entry per delete, the folder standing for everything deleted with it. A caller who may not restore an entry does not see it.',
      security,
      request: { params: WorkspaceParams, query: ListDeletedQuery },
      responses: {
        200: json(
          z.object({ data: z.array(DeletedNodeSchema), nextCursor: z.string().nullable() }),
          'The deleted nodes, newest delete first',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listDeleted(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/deleted/restore'),
      operationId: 'restoreNode',
      description:
        'Brings a deleted file, folder or skill back to the path it had, with everything deleted with it. A person only, with edit on a file and manage on a folder or a skill.',
      security,
      request: {
        params: WorkspaceParams,
        body: body(RestoreNodeBody, 'The deleted node to bring back'),
      },
      responses: {
        200: json(
          z.object({ node: NodeSchema, restored: z.number().int() }),
          'The node at its path again, and how many nodes came back with it',
        ),
        ...errors,
        409: json(
          ErrorSchema,
          'A live node holds the path (conflict; error.reason path_taken), a live skill holds the name (conflict; error.reason name_taken), or a SKILL.md cannot come back as it was: its folder was renamed after the delete, or is inside another skill now (conflict, no reason). Nothing is renamed and nothing comes back',
        ),
        ...limited,
      },
    }),
    async (c) => c.json(await restoreNode(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/tags'),
      operationId: 'listTags',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          z.object({ data: z.array(z.object({ tag: z.string(), count: z.number().int() })) }),
          'The tags on nodes the caller can read, most used first, at most 500',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listTags(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/nodes/meta'),
      operationId: 'getNodeMeta',
      security,
      request: { params: WorkspaceParams, query: PathQuery },
      responses: {
        200: json(NodeMetaDetailSchema, "The node's tags, label, description and review dates"),
        ...errors,
      },
    }),
    async (c) => c.json(await getNodeMeta(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: ws('/nodes/meta'),
      operationId: 'updateNodeMeta',
      description:
        'Sets the fields given; null clears one. Tags and the description need edit. Sensitivity, reviewBy and reviewEveryDays need manage and a person: 403 forbidden when a field needs more than the caller has, and then nothing is changed.',
      security,
      request: {
        params: WorkspaceParams,
        body: body(UpdateNodeMetaBody, 'The node and the fields to change'),
      },
      responses: {
        200: json(
          NodeMetaDetailSchema,
          'The node as it is now. A key without the read scope gets the tags and the description it sent, and every other stored field empty',
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await updateNodeMeta(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/nodes/reviewed'),
      operationId: 'markReviewed',
      description:
        'Marks the node reviewed now and moves its review date on by the cadence that applies, or clears the date when there is none. Needs edit on the node: a folder reviewer without edit is refused.',
      security,
      request: { params: WorkspaceParams, body: body(MarkReviewedBody, 'The node') },
      responses: {
        200: json(NodeMetaDetailSchema, 'The node as it is now'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await markReviewed(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/graph'),
      operationId: 'getGraph',
      description:
        'The folders, files and skills the caller can read under a folder, newest change first up to the limit, with the folders that connect them; and the edges between them. Nothing the caller cannot read is in it, as a node or as the end of an edge. 404 for a folder the caller cannot read.',
      security,
      request: { params: WorkspaceParams, query: GraphQuery },
      responses: { 200: json(GraphSchema, 'The nodes and the edges'), ...errors },
    }),
    async (c) => c.json(await getGraph(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/graph/memories'),
      operationId: 'listGraphMemories',
      description:
        'The memories that cite a node, among those the caller can read. 404 for a node the caller cannot read.',
      security,
      request: { params: WorkspaceParams, query: GraphMemoriesQuery },
      responses: {
        200: json(z.object({ data: z.array(MemorySchema) }), 'The memories, best score first'),
        ...errors,
      },
    }),
    async (c) => c.json(await listGraphMemories(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  return router;
}
