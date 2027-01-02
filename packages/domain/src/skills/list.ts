import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { loadNodeFacts } from '../tree/nodes.ts';
import type { Ctx, Skill } from '../types.ts';
import { describeReleases, type ReleaseRow, releasesQuery } from './load.ts';

/** GET skills: every skill the caller can see, by name, at its newest release. */
export async function listSkills(ctx: Ctx, caller: Caller): Promise<{ data: Skill[] }> {
  requireScope(caller, 'read');
  const prefix = caller.pathPrefix;
  const filter = prefix
    ? sql`(s.path = ${prefix} or starts_with(s.path, ${`${prefix}/`}))`
    : sql`true`;
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // an empty list decrypts nothing
    const rows = await tx.execute<ReleaseRow>(sql`${releasesQuery(filter)} order by s.name`);
    // One statement for the whole list, before the audit event.
    const facts = await loadNodeFacts(
      tx,
      rows.map((row) => row.id),
    );
    // Without those hidden from the caller since the row was read.
    const shown = rows.flatMap((row) => {
      const fact = facts.get(row.id);
      return fact ? [{ ...row, fact }] : [];
    });
    const descriptions = await describeReleases(tx, ctx, caller, shown);
    const data = shown.map(
      (row): Skill => ({
        name: row.name,
        path: row.path,
        description: descriptions.get(row.release_id) ?? '',
        version: Number(row.version),
        updatedAt: new Date(row.created_at).toISOString(),
        owner: row.fact.owner,
        restricted: row.fact.restricted,
        level: row.fact.level,
      }),
    );
    await recordAudit(tx, caller, {
      action: 'skill.list',
      resourceKind: 'skill',
      detail: { count: data.length },
    });
    return { data };
  });
}
