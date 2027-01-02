import { z } from '@hono/zod-openapi';

// The fields after message belong to one refusal each, named first in the description. The
// domain puts them on a DomainError's extra; app.onError and the MCP tools spread them into error.
export const ErrorSchema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      currentVersion: z
        .number()
        .int()
        .optional()
        .openapi({ description: 'On 409: the version the file is at' }),
      kind: z
        .enum(['write', 'search'])
        .optional()
        .openapi({ description: 'On 429 too_many_requests: the limit the key is over' }),
      limit: z.number().int().optional().openapi({
        description:
          'On 429 too_many_requests: calls of that kind allowed a minute. On 413 file_too_large from PUT files/original: the largest size in bytes that reason allows',
      }),
      retryAfterSeconds: z
        .number()
        .int()
        .optional()
        .openapi({ description: 'On 429 too_many_requests: seconds to wait, as in Retry-After' }),
      sizeBytes: z.number().int().optional().openapi({
        description:
          'On 413 file_too_large and source_too_large: the size of the body in UTF-8 bytes',
      }),
      maxBytes: z.number().int().optional().openapi({
        description:
          'On 413 file_too_large and source_too_large: the largest body this server stores',
      }),
      reason: z
        .enum([
          'large_deletions',
          'own_proposal',
          'not_reviewer',
          'path_taken',
          'name_taken',
          'cannot_write',
          'unsupported_type',
          'type_mismatch',
          'macro',
          'in_skill',
          'original',
          'quota',
          'storage_full',
          'email_unverified',
          'task_state',
          'tentative',
          'secrets',
          'already_running',
          'answered',
          'ended',
        ])
        .optional()
        .openapi({
          description:
            "On 403 key_paused: why the key is paused (large_deletions). On 403 forbidden from an accept or a dismiss: own_proposal, the caller asked for this review; not_reviewer, the folder has reviewers and the caller is not one. On 409 conflict from a restore: path_taken, a live node holds the path; name_taken, a live skill holds the name. On 409 conflict from PUT reviewers: cannot_write, that reviewer cannot write there. On 409 conflict from GET audit/verify: already_running, another check of the workspace is running. On 400 invalid_request from PUT files/original: unsupported_type, type_mismatch, macro, in_skill; secrets, a board whose text had something redacted that its JSON cannot be masked to hide. On 413 file_too_large from PUT files/original: original, the bytes are over ORIGINAL_MAX_BYTES; quota, the workspace's originals are full; storage_full, the server's disk is near full. On 403 not_invited: email_unverified, the identity provider has not verified the email the caller signed in with, so no membership was claimed. On 400 invalid_request from POST memories: task_state, the text is the state of a task and not knowledge; tentative, the text is a guess. On 409 conflict from POST agent-board/talks/{talk}/answer: answered, somebody else answered since the caller opened the talk; ended, every agent in the talk has ended",
        }),
      pausedAt: z.iso
        .datetime()
        .optional()
        .openapi({ description: 'On 403 key_paused: when the key was paused' }),
      access: z
        .record(z.string(), z.unknown())
        .optional()
        .openapi({ description: 'On 403 and 404: why access was refused, and what would help' }),
      forgottenId: z.uuid().optional().openapi({
        description: 'On 409 forgotten: the forgotten memory the save matches',
      }),
      duplicateOf: z
        .object({ kind: z.enum(['file']), id: z.uuid(), path: z.string() })
        .optional()
        .openapi({
          description:
            'On 409 already_known: the file that already says it. A key without the read scope gets the code and the message only',
        }),
      keptPercent: z.number().int().optional().openapi({
        description: 'On 409 large_deletion: the share of the file the write would keep, 0 to 100',
      }),
      path: z.string().optional().openapi({
        description:
          'On 409 large_deletion: the file the write would cut. On 422 untrusted_content: the file the write was refused for',
      }),
    }),
  })
  .openapi('Error');
export const RefSchema = z.object({ id: z.uuid(), displayName: z.string() }).openapi('Ref');

/**
 * A registered component or null. Never `.nullable()` on one: the generator then writes the null
 * into the shared component (every Node in the SDK became Node | null) or into an allOf the SDK
 * types as never. packages/sdk/openapi.json must keep each component non-null.
 */
export const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
export const PathSchema = z.string().min(1).max(1024);
export const VisibilitySchema = z.enum(['workspace', 'private']);
export const LevelSchema = z.enum(['view', 'edit', 'manage']);

/** A true or false query parameter: the words true and false, parsed to a boolean. Any other word is 400. */
export const booleanQuery = (name: string) =>
  z
    .preprocess(
      (value) => (value === 'true' ? true : value === 'false' ? false : value),
      z.boolean(),
    )
    .optional()
    .openapi({ param: { name, in: 'query' }, type: 'boolean' });
export const WorkspaceParams = z.object({
  workspace: z
    .string()
    .min(1)
    .max(100)
    .openapi({ param: { name: 'workspace', in: 'path' }, description: 'The workspace slug' }),
});
export const IdParams = WorkspaceParams.extend({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});
