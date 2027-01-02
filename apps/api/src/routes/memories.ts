import { createRoute, z } from '@hono/zod-openapi';
import {
  acceptMemory,
  archiveMemories,
  countMemories,
  forget,
  getMemory,
  listMemories,
  moveMemories,
  rejectMemory,
  remember,
  restoreMemory,
} from '@onebrain/domain';
import { IdParams, orNull, WorkspaceParams } from '../schemas/common.ts';
import {
  ArchiveMemoriesBody,
  ArchiveMemoriesResultSchema,
  CountMemoriesQuery,
  ForgetBody,
  ListMemoriesQuery,
  MemoryCountsSchema,
  MemorySchema,
  MoveMemoriesBody,
  MoveMemoriesResultSchema,
  RejectMemoryBody,
  RememberBody,
} from '../schemas/content.ts';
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

/** Memories: remember, list, count, read, review, forget, move and archive. */
export function memoriesRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories'),
      operationId: 'remember',
      security,
      request: { params: WorkspaceParams, body: body(RememberBody, 'What to remember') },
      responses: {
        200: json(
          MemorySchema,
          "The same memory already existed. A key without the read scope gets it with the text it sent, no source and no name but its own and its person's",
        ),
        201: json(MemorySchema, 'The new memory'),
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      const result = await remember(ctx, callerOf(c), c.req.valid('json'));
      return result.created ? c.json(result.memory, 201) : c.json(result.memory, 200);
    },
  );

  // Before memories/{id}: the first route that matches a path answers it.
  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/memories/counts'),
      operationId: 'countMemories',
      description:
        "How many memories the caller may read, in all and for each folder that holds some, for any mix of folder, status and kind. Exact: the counts are kept as memories change, except while the workspace's first count runs (counting true), when they may read low.",
      security,
      request: { params: WorkspaceParams, query: CountMemoriesQuery },
      responses: {
        200: json(MemoryCountsSchema, 'The total and the count of each folder'),
        ...errors,
      },
    }),
    async (c) => c.json(await countMemories(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories/move'),
      operationId: 'moveMemories',
      description:
        "Moves up to 200 memories to a folder, whose readers become theirs. A person, or an agent with the remember scope, with write access where each memory is and where it goes. A move that widens a memory's readers needs manage on the folder it is in; an agent's needs the workspace setting agentsMayWiden. Into the caller's private folder (me/...) goes only a memory nobody else saved or saved into (the caller's are the caller, its person and that person's agents), or one already private to the caller. A memory whose text is already live in the destination merges into that one, which keeps the stronger tier and an acceptance; one whose text was forgotten there is skipped. Skipped as refused: a merge the server never makes, whoever asks. With from, a memory no longer live and directly in that folder is skipped as elsewhere. A deadlock answers 409 conflict with nothing written: send it again.",
      security,
      request: {
        params: WorkspaceParams,
        body: body(
          MoveMemoriesBody,
          'The memories, the folder they go to and the one they are planned to be in',
        ),
      },
      responses: {
        200: json(
          MoveMemoriesResultSchema,
          'How many moved and merged, and each one skipped with why',
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await moveMemories(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories/archive'),
      operationId: 'archiveMemories',
      description:
        'Archives up to 200 live memories: out of search and recall unless asked for, nothing deleted, and POST memories/{id}/restore brings one back. A person, or an agent with the remember scope, with write access on the folder. A memory an applied change cites is skipped as refused, as the dream pass never archives one. With from, a memory no longer live and directly in that folder is skipped as elsewhere. A deadlock answers 409 conflict with nothing written: send it again.',
      security,
      request: {
        params: WorkspaceParams,
        body: body(ArchiveMemoriesBody, 'The memories, and the folder they are planned to be in'),
      },
      responses: {
        200: json(
          ArchiveMemoriesResultSchema,
          'How many were archived, and each one skipped with why',
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await archiveMemories(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/memories/{id}'),
      operationId: 'getMemory',
      security,
      request: { params: IdParams },
      responses: { 200: json(MemorySchema, 'The memory'), ...errors },
    }),
    async (c) => c.json(await getMemory(ctx, callerOf(c), { id: c.req.valid('param').id }), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories/{id}/forget'),
      operationId: 'forget',
      security,
      request: { params: IdParams, body: body(ForgetBody, 'Why, and what is true instead') },
      responses: {
        200: json(
          z.object({ memory: MemorySchema, replacement: orNull(MemorySchema) }),
          "The retired memory and the correction that replaces it. A key without the read scope gets the retired memory with an empty text, no source and no name but its own and its person's, and of the replacement the correction it sent",
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      const input = { id: c.req.valid('param').id, ...c.req.valid('json') };
      return c.json(await forget(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/memories'),
      operationId: 'listMemories',
      description:
        "The memories the caller may read, newest first. With source, those whose source has that reference, or has it with only what is written after a session's: /<path> for a subagent, #v<n> and #distilled for a version, #part-<n>, @<offset> and #turn-<n> for a part. Any other # or @ is part of another source's own name, as in page:https://medium.com/@someone, and is not taken. A source the caller may not read answers as one that does not exist: an empty page.",
      security,
      request: { params: WorkspaceParams, query: ListMemoriesQuery },
      responses: {
        200: json(
          z.object({ data: z.array(MemorySchema), nextCursor: z.string().nullable() }),
          'The memories the caller may read, newest first',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listMemories(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories/{id}/accept'),
      operationId: 'acceptMemory',
      security,
      request: { params: IdParams },
      responses: { 200: json(MemorySchema, 'The accepted memory'), ...errors, ...limited },
    }),
    async (c) => c.json(await acceptMemory(ctx, callerOf(c), { id: c.req.valid('param').id }), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories/{id}/reject'),
      operationId: 'rejectMemory',
      security,
      request: { params: IdParams, body: body(RejectMemoryBody, 'Optionally, why') },
      responses: { 200: json(MemorySchema, 'The rejected memory'), ...errors, ...limited },
    }),
    async (c) => {
      const input = { id: c.req.valid('param').id, ...c.req.valid('json') };
      return c.json(await rejectMemory(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/memories/{id}/restore'),
      operationId: 'restoreMemory',
      description:
        'Brings a retired or archived memory back with the status it had. A person, or an agent with the remember scope.',
      security,
      request: { params: IdParams },
      responses: {
        200: json(
          MemorySchema,
          "The restored memory. A key without the read scope gets it with an empty text, no source and no name but its own and its person's",
        ),
        ...errors,
        ...limited,
      },
    }),
    async (c) => c.json(await restoreMemory(ctx, callerOf(c), c.req.valid('param').id), 200),
  );

  return router;
}
