import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import type { Ctx, Sensitivity } from '../types.ts';

/** A tag: lowercase letters, digits and hyphens, starting with a letter or digit, at most 32 characters. */
export const TAG_RULE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** The most tags one filter asks for, in GET tree and POST search. */
export const MAX_FILTER_TAGS = 10;
const SENSITIVITY_VALUES: readonly string[] = ['public', 'internal', 'confidential'];
/** The most tags GET tags answers. */
const MAX_LISTED = 500;

const invalid = (message: string) => new DomainError('invalid_request', message);

/** A comma list's parts (GET tree) or an array's items (POST search), trimmed, empty ones and repeats dropped. */
function partsOf(value: string | string[] | undefined): unknown[] {
  if (value == null) return []; // the MCP may send null
  const list: unknown[] = Array.isArray(value) ? value : String(value).split(',');
  const parts = list.map((part) => (typeof part === 'string' ? part.trim() : part));
  return [...new Set(parts.filter((part) => part !== ''))];
}

/** The tags a filter asks for: every one must be on a node for it to pass. 400 for a bad tag or more than 10. */
export function parseTagFilter(value: string | string[] | undefined): string[] {
  const tags = partsOf(value);
  if (!tags.every((tag) => typeof tag === 'string' && TAG_RULE.test(tag))) {
    throw invalid(
      'A tag to filter by is lowercase letters, digits and hyphens, starting with a letter or digit, at most 32 characters',
    );
  }
  if (tags.length > MAX_FILTER_TAGS) throw invalid(`Filter by at most ${MAX_FILTER_TAGS} tags`);
  return tags as string[];
}

/** The sensitivities a filter asks for: a node passes with any of them. 400 for another word. */
export function parseSensitivityFilter(value: string | string[] | undefined): Sensitivity[] {
  const values = partsOf(value);
  if (!values.every((item) => typeof item === 'string' && SENSITIVITY_VALUES.includes(item))) {
    throw invalid('sensitivity is public, internal or confidential');
  }
  return values as Sensitivity[];
}

/**
 * GET tags: tags on live readable nodes with counts, most used first, then name, at most 500. A
 * prefix-limited key counts only under it. A file at version 0 is not there.
 */
export async function listTags(
  ctx: Ctx,
  caller: Caller,
): Promise<{ data: { tag: string; count: number }[] }> {
  requireScope(caller, 'read');
  const prefix = caller.pathPrefix?.replace(/(?<!\/)\/+$/, '') || null;
  const under = prefix
    ? sql`and (n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`
    : sql``;
  return withPrincipal(ctx.db, caller, async (tx) => {
    // Nothing here is decrypted, so nothing else would refuse a revoked workspace.
    await assertKeyActive(tx, caller.workspaceId);
    const rows = await tx.execute<{ tag: string; count: number }>(sql`
      select t.tag, count(distinct m.node_id)::int as count
        from node_meta m
        join nodes n on n.id = m.node_id and n.workspace_id = m.workspace_id
        cross join lateral unnest(m.tags) as t(tag)
       where m.workspace_id = ${caller.workspaceId}
         and n.deleted_at is null
         and (n.kind <> 'file' or coalesce(n.current_version, 0) > 0)
         and (n.visibility = 'workspace' or n.owner_principal_id = ${caller.actsAs})
         ${under}
       group by t.tag
       order by count(distinct m.node_id) desc, t.tag
       limit ${sql.raw(String(MAX_LISTED))}`);
    const data = rows.map((row) => ({ tag: row.tag, count: Number(row.count) }));
    await recordAudit(tx, caller, {
      action: 'tag.list',
      resourceKind: 'tag',
      resourceId: null,
      detail: { count: data.length },
    });
    return { data };
  });
}
