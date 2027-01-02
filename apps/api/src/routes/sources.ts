// Do not import the domain type File here: the upload is the global File.
import { createRoute, z } from '@hono/zod-openapi';
import { log } from '@onebrain/core';
import {
  BATCH_LIMIT,
  createSource,
  DomainError,
  deleteSource,
  deleteSourceBatch,
  getSource,
  listSources,
  MASK_RULES_HEADER,
  requireScope,
  rulesFingerprint,
} from '@onebrain/domain';
import { ErrorSchema, IdParams, WorkspaceParams } from '../schemas/common.ts';
import {
  CreateSourceBody,
  ListSourcesQuery,
  SourceDetailSchema,
  SourceListItemSchema,
  SourceSchema,
} from '../schemas/content.ts';
import { DeletedSourcesSchema, DeleteSourcesQuery } from '../schemas/stier.ts';
import {
  type AppDeps,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  sourceTooLarge,
  ws,
} from './shared.ts';

/** A signed-in caller's answer of the route that stores a source, with the header that names the rules. */
const naming = <R extends { description: string }>(response: R) => ({
  ...response,
  headers: z.object({
    [MASK_RULES_HEADER]: z.string().optional().openapi({
      description:
        'The rules this server masks a source by: the SHA-256 of its redactor. A client that masks a long session before it cuts it in parts does so only when its own rules are these, and names them in the same header on each part. Absent when the server cannot read them',
      example: '3fa02ef8ddb0d1507a909b6108ba918e304399f35f8b4bcb3697752b776f4523',
    }),
  }),
});

/** Sources: session transcripts and uploads that memories are drawn from. An agent key's delete of one counts toward its pause. */
export function sourcesRoutes({ ctx }: AppDeps) {
  const router = newRouter();
  // Said once a process: it stays so until the server starts again, and only the operator can tell.
  let isUnnamedSaid = false;
  const unnamed = (error: unknown) => {
    if (!isUnnamedSaid) {
      isUnnamedSaid = true;
      const reason = error instanceof Error ? error.message : 'unknown';
      log.warn('The masking rules have no name: clients cut a long session before it is masked', {
        reason,
      });
    }
    return null;
  };

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/sources'),
      operationId: 'createSource',
      description:
        'Stores a session transcript or an upload. Content over SOURCE_MAX_BYTES (8,000,000 bytes by default) is refused with 413 source_too_large.',
      security,
      request: {
        params: WorkspaceParams,
        body: {
          required: true,
          description: 'A session transcript or an upload',
          content: { 'multipart/form-data': { schema: CreateSourceBody } },
        },
      },
      responses: {
        ...errors,
        ...limited,
        200: naming(json(SourceSchema, 'This content was stored before')),
        201: naming(json(SourceSchema, 'Stored')),
        400: naming(errors[400]),
        403: naming(errors[403]),
        404: naming(errors[404]),
        409: naming(
          json(
            ErrorSchema,
            `The ${MASK_RULES_HEADER} header of the request says this content was masked by other rules than this server masks by (conflict): nothing was stored, send it as it is`,
          ),
        ),
        413: naming(sourceTooLarge[413]),
        423: naming(errors[423]),
      },
    }),
    async (c) => {
      // Which rules this server masks a source by, on every answer to a signed-in caller, a
      // refusal too: the 413 that says the largest source is where a client reads it. A client
      // masks a long session itself before it cuts it only when its rules are these (DEV-37367).
      // A server that cannot read them names none, and stores the source all the same: the
      // client then cuts first, as for a server from before this.
      const rules = await rulesFingerprint().catch(unnamed);
      if (rules) c.header(MASK_RULES_HEADER, rules);
      // A client that masked a part itself says by which rules, in the same header. Masked by
      // others, it is refused and nothing of it is stored: masked again by these it could keep
      // what these alone would mask, as when a deploy falls between two parts of a session. The
      // client then sends the session as it is. A caller who may store nothing hears that first, as
      // from createSource.
      const caller = callerOf(c);
      const maskedBy = c.req.header(MASK_RULES_HEADER);
      if (maskedBy !== undefined && maskedBy !== rules) {
        requireScope(caller, 'remember');
        throw new DomainError(
          'conflict',
          'This content was masked by other rules than this server masks by: send it as it is',
        );
      }
      const { content, ...fields } = c.req.valid('form');
      const source = await createSource(
        ctx,
        caller,
        { ...fields, content: await content.text() },
        // Fires when the client closes the connection: its redaction then frees its thread.
        { signal: c.req.raw.signal },
      );
      return source.duplicate ? c.json(source, 200) : c.json(source, 201);
    },
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/sources/{id}'),
      operationId: 'deleteSource',
      description:
        "Deletes a session or an upload for good, with every quote taken from it and every memory learned only from it. Needs write access to its folder; a private one only its owner deletes. Each delete by an agent key counts toward the key's pause: the one that would be its 50th counted event in 10 minutes, or its 1,000th in 24 hours, pauses the key instead and answers 403 key_paused, and nothing is deleted.",
      security,
      request: { params: IdParams },
      responses: {
        204: { description: 'Deleted, with every quote taken from it' },
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      await deleteSource(ctx, callerOf(c), { id: c.req.valid('param').id });
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/sources'),
      operationId: 'listSources',
      security,
      request: { params: WorkspaceParams, query: ListSourcesQuery },
      responses: {
        200: json(
          z.object({ data: z.array(SourceListItemSchema), nextCursor: z.string().nullable() }),
          'The sources the caller may read, newest first, without their text',
        ),
        ...errors,
      },
    }),
    // Each source with its summary and contentRemovedAt, both answered by the domain.
    async (c) => c.json(await listSources(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/sources/{id}'),
      operationId: 'getSource',
      security,
      request: { params: IdParams },
      responses: { 200: json(SourceDetailSchema, 'The source and an excerpt'), ...errors },
    }),
    async (c) => c.json(await getSource(ctx, callerOf(c), { id: c.req.valid('param').id }), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/sources'),
      operationId: 'deleteSourceBatch',
      description: `Deletes the sources one import run saved, named by the batch reference the run gave them, and every memory only they supported. At most ${BATCH_LIMIT.toLocaleString('en-US')} sources per call, so a call ends in seconds: \`remaining\` counts the ones left, and calling again deletes the next ones until it is 0.`,
      security,
      request: { params: WorkspaceParams, query: DeleteSourcesQuery },
      responses: { 200: json(DeletedSourcesSchema, 'How much was deleted'), ...errors, ...limited },
    }),
    async (c) =>
      c.json(await deleteSourceBatch(ctx, callerOf(c), { batch: c.req.valid('query').batch }), 200),
  );

  return router;
}
