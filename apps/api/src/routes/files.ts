// Do not import the domain type File here: the upload is the global File.
import { createRoute, z } from '@hono/zod-openapi';
import {
  getFile,
  getOriginal,
  listVersions,
  putFile,
  putOriginal,
  restoreFile,
} from '@onebrain/domain';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import {
  FileSchema,
  FileVersionSchema,
  GetFileQuery,
  GetOriginalQuery,
  PathQuery,
  PutFileBody,
  PutOriginalBody,
  RestoreFileBody,
} from '../schemas/content.ts';
import {
  type AppDeps,
  body,
  callerOf,
  conflict,
  errors,
  json,
  limited,
  newRouter,
  security,
  tooLarge,
  untrusted,
  ws,
} from './shared.ts';

/** Files, their versions and their originals (the uploaded bytes). */
export function filesRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/files'),
      operationId: 'getFile',
      security,
      request: { params: WorkspaceParams, query: GetFileQuery },
      responses: {
        200: json(FileSchema, 'The file at its current or the asked version'),
        ...errors,
      },
    }),
    async (c) => c.json(await getFile(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/files'),
      operationId: 'putFile',
      security,
      request: {
        params: WorkspaceParams,
        body: body(PutFileBody, 'The new body and the version it was based on'),
      },
      responses: {
        200: json(FileSchema, 'The file at its new version'),
        ...errors,
        403: json(
          ErrorSchema,
          "The caller may not write here (forbidden), or the write asks for review, or it is an agent's or came through MCP and the folder or the skill takes changes from people only (forbidden): save it as a memory instead",
        ),
        409: json(
          ErrorSchema,
          "Stale baseVersion (conflict; error.currentVersion has the current one), or an agent's write or any write through MCP would remove most of a shared file (large_deletion; error.path, error.keptPercent). An import may send allowLargeDeletion",
        ),
        ...tooLarge,
        ...untrusted,
        ...limited,
      },
    }),
    async (c) => c.json(await putFile(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/files/versions'),
      operationId: 'listVersions',
      security,
      request: { params: WorkspaceParams, query: PathQuery },
      responses: {
        200: json(z.object({ data: z.array(FileVersionSchema) }), 'Every version, newest first'),
        ...errors,
      },
    }),
    async (c) => c.json(await listVersions(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/files/restore'),
      operationId: 'restoreFile',
      security,
      request: {
        params: WorkspaceParams,
        body: body(RestoreFileBody, 'The version to bring back as a new version'),
      },
      responses: {
        200: json(
          FileSchema,
          'The file at its new version. A key without the read scope gets it with an empty body',
        ),
        ...errors,
        409: json(
          ErrorSchema,
          "The file changed while it was being restored (conflict; error.currentVersion has the current one), the version is a board save that was not kept, or had no original and the file has one now (conflict, no currentVersion), an agent's restore or any restore through MCP would remove most of the file (large_deletion; error.path, error.keptPercent), or would bring back what a memory that was forgotten, corrected or moved out of the file's readers' reach said (outdated; error.path)",
        ),
        ...limited,
      },
    }),
    async (c) => c.json(await restoreFile(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/files/original'),
      operationId: 'putOriginal',
      description:
        'A new version of a file from uploaded bytes (a PDF, a Word or Excel file, a board) and the text the client read from them. The type is read from the bytes and must match the extension of the path. People only, never an agent key or an MCP client, and never inside a skill folder. Text with instructions aimed at an AI is refused with 422 unless the upload is made in the web app. Answers 404 when this server stores no originals.',
      security,
      request: {
        params: WorkspaceParams,
        body: {
          required: true,
          description: 'The path, the version the upload was based on, the text and the bytes',
          content: { 'multipart/form-data': { schema: PutOriginalBody } },
        },
      },
      responses: {
        200: json(FileSchema, 'The file at its new version, with its original'),
        ...errors,
        400: json(
          ErrorSchema,
          'The request is not valid, or the bytes are refused (invalid_request; error.reason unsupported_type, type_mismatch, macro or in_skill), or a board holds something redacted from its text that cannot be masked in it (invalid_request; error.reason secrets)',
        ),
        ...conflict,
        413: json(
          ErrorSchema,
          "The bytes are over the largest original, the workspace's originals are full, or the server's disk is near full (file_too_large; error.limit, error.reason original, quota or storage_full); the text is over the largest file (file_too_large; error.sizeBytes, error.maxBytes); or the request body is over 16 MB (payload_too_large)",
        ),
        ...untrusted,
        ...limited,
      },
    }),
    async (c) => {
      const { file, ...fields } = c.req.valid('form');
      const input = { ...fields, file: new Uint8Array(await file.arrayBuffer()) };
      return c.json(await putOriginal(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/files/original'),
      operationId: 'getOriginal',
      description:
        "The bytes of a file's original, at its current or the asked version: the newest original at or before that version. Always a download, never shown inline. Answers 404 for a file with no original and when this server stores no originals.",
      security,
      request: { params: WorkspaceParams, query: GetOriginalQuery },
      responses: {
        200: {
          description: 'The bytes as uploaded, as an attachment',
          content: {
            'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) },
          },
        },
        ...errors,
        ...limited,
      },
    }),
    async (c) => {
      const original = await getOriginal(ctx, callerOf(c), c.req.valid('query'));
      // RFC 5987: encodeURIComponent leaves ' ( ) * as they are, and none of them may stand bare.
      const name = encodeURIComponent(original.name).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      // Never the uploaded type and never inline: the app is served from this origin.
      return new Response(original.bytes, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${name}`,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Content-Length': String(original.bytes.byteLength),
        },
      });
    },
  );

  return router;
}
