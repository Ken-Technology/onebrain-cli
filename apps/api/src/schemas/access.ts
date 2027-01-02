import { z } from '@hono/zod-openapi';
import { SCOPES } from '@onebrain/db';
import { LevelSchema, orNull, PathSchema, RefSchema } from './common.ts';

const id = z.uuid();
const query = (name: string) => ({ param: { name, in: 'query' as const } });

export const ExplainAccessQuery = z.object({
  // A member's email, an agent's name or a principal id. Left out: the caller.
  who: z.string().min(1).max(320).optional().openapi(query('who')),
  path: PathSchema.openapi(query('path')),
  for: z.enum(['read', 'write']).default('read').openapi(query('for')),
});

// found is false for a path under me/ that is not the subject's own, and for a path where the
// asker reads nothing. restrictedAt and a grant's path are paths, group is the group's name.
export const AccessExplanationSchema = z
  .object({
    found: z.boolean(),
    path: z.string(),
    action: z.enum(['read', 'write']),
    nodeId: id.nullable(),
    subject: z.object({
      id,
      kind: z.enum(['user', 'agent']),
      name: z.string(),
      actsAs: z.object({ id, name: z.string() }).nullable(),
      role: z.enum(['admin', 'editor', 'viewer']).nullable(),
      member: z.boolean(),
      deleted: z.boolean(),
    }),
    level: z.enum(['none', 'view', 'edit', 'manage']).nullable(),
    writePolicy: z.enum(['review', 'direct']).nullable(),
    reason: z.enum([
      'principal_deleted',
      'not_member',
      'node_deleted',
      'private_owner',
      'admin_role',
      'grant',
      'member_role',
      'restricted_no_grant',
      'private_space',
      'not_found',
    ]),
    restrictedAt: z.string().nullable(),
    grants: z.array(
      z.object({
        grantId: id,
        role: z.enum(['view', 'edit', 'manage']),
        through: z.enum(['direct', 'group']),
        path: z.string(),
        group: z.string().nullable(),
      }),
    ),
    why: z.array(z.string()),
    need: z.object({ text: z.string(), command: z.string().nullable() }).nullable(),
    keys: z
      .array(
        z.object({
          keyId: z.string(),
          scopes: z.array(z.enum(SCOPES)),
          pathPrefix: z.string().nullable(),
          state: z.enum(['active', 'expired', 'revoked', 'paused']),
          covers: z.boolean(),
        }),
      )
      .nullable(),
  })
  .openapi('AccessExplanation');

export const ReadersQuery = z.object({ path: PathSchema.openapi(query('path')) });

export const ReaderSchema = z
  .object({
    principal: z.object({
      id,
      name: z.string(),
      displayName: z.string(),
      kind: z.enum(['user', 'agent', 'group']),
      email: z.string().nullable(),
    }),
    level: LevelSchema.nullable().openapi({
      description: 'null unless the caller manages the path',
    }),
    reasons: z
      .array(z.string())
      .nullable()
      .openapi({ description: 'Why they can read it; null unless the caller manages the path' }),
  })
  .openapi('Reader');

export const AccessHistoryQuery = z.object({
  path: PathSchema.openapi(query('path')),
  limit: z.coerce.number().int().min(1).max(200).optional().openapi(query('limit')),
  cursor: z.string().max(200).optional().openapi(query('cursor')),
});

export const AccessEventSchema = z
  .object({
    at: z.iso.datetime(),
    actor: RefSchema,
    action: z.string().openapi({
      description:
        'grant.add, grant.change, grant.remove, folder.restrict, folder.open, reviewer.add or reviewer.remove',
    }),
    grantee: orNull(RefSchema).openapi({
      description: "The grant's person or group, or the reviewer named or removed",
    }),
    level: LevelSchema.nullable(),
  })
  .openapi('AccessEvent');
