import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath } from '../agents/scopes.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { loadNodeFacts } from '../tree/nodes.ts';
import type { Ctx, SkillDetail } from '../types.ts';
import { parseFrontmatter } from './frontmatter.ts';

export type ReleaseRow = {
  id: string;
  name: string;
  path: string;
  release_id: string;
  version: number;
  files: Record<string, string>;
  frontmatter_enc: Buffer;
  created_at: string;
};

/**
 * The newest release of each skill that still counts: its folder and its SKILL.md are not deleted.
 * Row-level security decides which shared skills the caller sees.
 */
export const releasesQuery = (filter: ReturnType<typeof sql>) => sql`
  select s.id, s.name, s.path, v.id as release_id, v.version, v.files, v.frontmatter_enc, v.created_at
  from nodes s
  join lateral (select id, version, files, frontmatter_enc, created_at from skill_versions sv
                where sv.node_id = s.id order by sv.version desc limit 1) v on true
  where s.kind = 'skill' and s.deleted_at is null and ${filter}
    and exists (select 1 from nodes f where f.parent_id = s.id and f.name = 'SKILL.md' and f.deleted_at is null)`;

/**
 * The description in each release's frontmatter, by the release's id. Reads the key's row once for all of
 * them, not once for each, and no statement goes out before the last one is open.
 */
export async function describeReleases(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  rows: ReleaseRow[],
): Promise<Map<string, string>> {
  if (rows.length === 0) return new Map();
  return withFieldDecrypter(
    tx,
    ctx,
    caller.workspaceId,
    (decrypt) =>
      new Map(
        rows.map(({ release_id: id, frontmatter_enc: bytes }) => {
          const raw = decrypt('skill_versions.frontmatter_enc', id, bytes);
          return [id, parseFrontmatter(raw).description ?? ''];
        }),
      ),
  );
}

/**
 * The skill's folder and newest release, for every read and write of a skill by name. Checks the
 * workspace key first. 404 'No such skill', built from the name as typed alone, when the caller
 * sees no such skill or a key's path prefix does not cover it: a hidden skill and a missing one
 * answer the same.
 */
export async function findSkill(tx: Tx, caller: Caller, name: string): Promise<ReleaseRow> {
  await assertKeyActive(tx, caller.workspaceId); // a missing skill decrypts nothing
  const [row] = await tx.execute<ReleaseRow>(releasesQuery(sql`s.name = ${name}`));
  const missing = () => pathNotFound(tx, caller, name, 'No such skill');
  if (!row) throw await missing();
  try {
    requirePath(caller, row.path);
  } catch (error) {
    // A key limited to a path prefix gets the answer of a missing skill, not a sign that one exists.
    if (error instanceof DomainError && error.code === 'insufficient_scope') throw await missing();
    throw error;
  }
  return row;
}

/** The skill with its release's files, for getSkill and exportSkill. 404 when the caller sees no such skill. */
export async function loadSkill(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  name: string,
): Promise<{ nodeId: string; skill: SkillDetail }> {
  const row = await findSkill(tx, caller, name);
  const description = (await describeReleases(tx, ctx, caller, [row])).get(row.release_id) ?? '';
  const ids = Object.values(row.files);
  const bodies = new Map<string, string>();
  if (ids.length > 0) {
    const versions = await tx.execute<{ id: string; body_enc: Buffer }>(
      sql`select id, body_enc from file_versions
          where id in (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})`,
    );
    for (const version of versions) {
      bodies.set(
        version.id,
        await decryptField(
          tx,
          ctx,
          caller.workspaceId,
          'file_versions.body_enc',
          version.id,
          version.body_enc,
        ),
      );
    }
  }
  const files = Object.entries(row.files)
    .map(([path, id]) => ({ path, body: bodies.get(id) ?? '' }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    nodeId: row.id,
    skill: {
      name: row.name,
      path: row.path,
      description,
      version: Number(row.version),
      updatedAt: new Date(row.created_at).toISOString(),
      files,
    },
  };
}

/**
 * GET skills/{name}'s reply: the skill and its files (loadSkill), and the caller's facts on the
 * skill folder: its owner, whether it is restricted, the caller's level. Records no audit event:
 * getSkill does, and the skill publish builds its reply with it.
 */
export async function readSkill(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  name: string,
): Promise<{ nodeId: string; skill: SkillDetail }> {
  const { nodeId, skill } = await loadSkill(tx, ctx, caller, name);
  const facts = (await loadNodeFacts(tx, [nodeId])).get(nodeId);
  return {
    nodeId,
    skill: facts
      ? { ...skill, owner: facts.owner, restricted: facts.restricted, level: facts.level }
      : skill,
  };
}
