import { type Caller, nodeMeta, type Tx, withPrincipal } from '@onebrain/db';
import { inArray, type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { type AccessLevel, accessLevel, assertCanManage, assertCanWrite } from '../access/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, decryptField, encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { loadRefs } from '../files/shape.ts';
import { requirePerson } from '../identity/roles.ts';
import type { Ctx, MetaPatch, NodeMetaDetail, NodeRow, Sensitivity } from '../types.ts';
import { findNode, normalizePath } from './nodes.ts';

// Tags, sensitivity label, description and review dates, one node_meta row per node that has any
// (103-stage3-tables.sql). Listings read them through node_facts_meta; only these three functions read the
// row and decrypt the description.

const TAG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_TAGS = 20;
const MAX_DESCRIPTION = 2_000;
const SENSITIVITIES: readonly Sensitivity[] = ['public', 'internal', 'confidential'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DESCRIPTION = 'node_meta.description_enc';
/** Today as the server counts it: the UTC date. The review filters and counts use the same. */
const TODAY = sql`(now() at time zone 'utc')::date`;
/** The fields PATCH takes, in the order the audit detail names them. */
const FIELDS = ['tags', 'description', 'sensitivity', 'reviewBy', 'reviewEveryDays'] as const;
type Field = (typeof FIELDS)[number];
/** Sensitivity and review dates: manage on the node, and a person. Tags and description: edit. */
const MANAGE_FIELDS: readonly Field[] = ['sensitivity', 'reviewBy', 'reviewEveryDays'];

type MetaRow = typeof nodeMeta.$inferSelect;
/** The fields a write changes: values, or SQL such as now(). */
type MetaValues = {
  [K in Exclude<keyof MetaRow, 'nodeId' | 'workspaceId' | 'updatedBy' | 'updatedAt'>]?:
    | MetaRow[K]
    | SQL;
};
type Cadence = { days: number; from: string } | null;

const invalid = (message: string) => new DomainError('invalid_request', message);

function metaPath(raw: string): string {
  const path = normalizePath(raw);
  if (path === '') {
    throw invalid('The workspace root has no properties: name a folder or a file');
  }
  return path;
}

/** The live node at the path, or the 404 a missing one gets. A file at version 0 is not there yet. */
async function liveNode(tx: Tx, caller: Caller, path: string): Promise<NodeRow> {
  const node = await findNode(tx, caller, path);
  if (!node || (node.kind === 'file' && !node.currentVersion)) {
    throw await pathNotFound(tx, caller, path, 'Not found');
  }
  return node;
}

/**
 * The node's own node_meta row and the cadence of the nearest folder above that has one, through the select
 * policy, so an unreadable folder's path never shows. A folder's path is the node's path cut at its place in
 * `ancestors`.
 */
async function loadMeta(
  tx: Tx,
  node: NodeRow,
): Promise<{ own: MetaRow | undefined; inherited: Cadence }> {
  const rows = await tx
    .select()
    .from(nodeMeta)
    .where(inArray(nodeMeta.nodeId, [...node.ancestors, node.id]));
  const byId = new Map(rows.map((row) => [row.nodeId, row]));
  const names = node.path.split('/');
  for (let depth = node.ancestors.length - 1; depth >= 0; depth -= 1) {
    const days = byId.get(node.ancestors[depth] as string)?.reviewEveryDays;
    if (days !== null && days !== undefined) {
      return {
        own: byId.get(node.id),
        inherited: { days, from: names.slice(0, depth + 1).join('/') },
      };
    }
  }
  return { own: byId.get(node.id), inherited: null };
}

/** The node's own cadence, or else the one it inherits. */
const cadenceOf = (node: NodeRow, own: MetaRow | undefined, inherited: Cadence): Cadence =>
  own?.reviewEveryDays !== null && own?.reviewEveryDays !== undefined
    ? { days: own.reviewEveryDays, from: node.path }
    : inherited;

/** NodeMetaDetail for a node the caller can see. Decrypts the description: never call it for a listing. */
async function toDetail(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  node: NodeRow,
  level: AccessLevel,
  own: MetaRow | undefined,
  reviewEvery: Cadence,
): Promise<NodeMetaDetail> {
  const description = own?.descriptionEnc
    ? await decryptField(tx, ctx, caller.workspaceId, DESCRIPTION, node.id, own.descriptionEnc)
    : null;
  const reviewedBy = own?.reviewedBy
    ? ((await loadRefs(tx, [own.reviewedBy])).get(own.reviewedBy) ?? null)
    : null;
  return {
    path: node.path,
    tags: own?.tags ?? [],
    sensitivity: own?.sensitivity ?? null,
    description,
    reviewBy: own?.reviewBy ?? null,
    reviewEveryDays: own?.reviewEveryDays ?? null,
    reviewEvery,
    reviewedAt: own?.reviewedAt ? own.reviewedAt.toISOString() : null,
    reviewedBy,
    can: {
      edit: level === 'edit' || level === 'manage',
      manage: level === 'manage' && caller.kind !== 'agent',
    },
  };
}

/** The caller's level on a node findNode returned, or the 404 a missing node gets. */
async function levelOn(tx: Tx, caller: Caller, node: NodeRow): Promise<AccessLevel> {
  const level = await accessLevel(tx, node.id);
  if (level === null) {
    throw await pathNotFound(tx, caller, node.path, 'Not found');
  }
  return level;
}

/** Inserts the node's node_meta row or changes the fields given on it, and returns the row. */
async function upsertMeta(
  tx: Tx,
  caller: Caller,
  node: NodeRow,
  values: MetaValues,
): Promise<MetaRow> {
  const [row] = await tx
    .insert(nodeMeta)
    .values({
      ...values,
      nodeId: node.id,
      workspaceId: caller.workspaceId,
      updatedBy: caller.principalId,
    })
    .onConflictDoUpdate({
      target: nodeMeta.nodeId,
      set: { ...values, updatedBy: caller.principalId, updatedAt: sql`now()` },
    })
    .returning();
  return row as MetaRow;
}

/** GET nodes/meta: a node's tags, sensitivity, description and review dates. View on the node. */
export async function getNodeMeta(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<NodeMetaDetail> {
  requireScope(caller, 'read');
  const path = metaPath(input.path);
  requirePath(caller, path);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // A node with no description decrypts nothing, and a revoked workspace still answers 423.
    await assertKeyActive(tx, caller.workspaceId);
    const node = await liveNode(tx, caller, path);
    const level = await levelOn(tx, caller, node);
    const { own, inherited } = await loadMeta(tx, node);
    const detail = await toDetail(
      tx,
      ctx,
      caller,
      node,
      level,
      own,
      await shownCadence(tx, node, own, inherited),
    );
    await recordAudit(tx, caller, {
      action: 'node.meta.read',
      resourceKind: node.kind,
      resourceId: node.id,
      detail: {},
    });
    return detail;
  });
}

type Changes = {
  fields: Field[];
  tags?: string[];
  description?: string | null; // plaintext, encrypted in the transaction
  sensitivity?: Sensitivity | null;
  reviewBy?: string | null;
  reviewEveryDays?: number | null;
};

/** Checks every field sent, before anything is read. null (and [] for tags, '' for a description) clears. */
function changesOf(input: MetaPatch): Changes {
  const changes: Changes = { fields: FIELDS.filter((field) => input[field] !== undefined) };
  if (input.tags !== undefined) {
    const tags: unknown = input.tags ?? [];
    if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string' && TAG.test(tag))) {
      throw invalid(
        'A tag is lowercase letters, digits and hyphens, starting with a letter or digit, at most 32 characters',
      );
    }
    changes.tags = [...new Set(tags as string[])].sort();
    if (changes.tags.length > MAX_TAGS) {
      throw invalid(`A node has at most ${MAX_TAGS} tags`);
    }
  }
  if (input.description !== undefined) {
    if (input.description !== null && typeof input.description !== 'string') {
      throw invalid('A description is text');
    }
    const text = input.description?.trim() ?? '';
    if (text.length > MAX_DESCRIPTION) {
      throw invalid('A description is at most 2,000 characters');
    }
    changes.description = text === '' ? null : text;
  }
  if (input.sensitivity !== undefined) {
    if (input.sensitivity !== null && !SENSITIVITIES.includes(input.sensitivity)) {
      throw invalid('sensitivity is public, internal or confidential');
    }
    changes.sensitivity = input.sensitivity;
  }
  if (input.reviewBy !== undefined) {
    const value = input.reviewBy;
    // Date rolls 2026-02-30 over to 2026-03-02 and makes 2026-02-32 invalid: both are refused.
    const at = typeof value === 'string' && DAY.test(value) ? new Date(`${value}T00:00:00Z`) : null;
    const real =
      value === null ||
      (at !== null && !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value);
    if (!real) {
      throw invalid('reviewBy is a date, YYYY-MM-DD');
    }
    changes.reviewBy = value;
  }
  if (input.reviewEveryDays !== undefined) {
    const days = input.reviewEveryDays;
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 730)) {
      throw invalid('reviewEveryDays is a whole number of days from 1 to 730');
    }
    changes.reviewEveryDays = days;
  }
  if (changes.fields.length === 0) {
    throw invalid(
      'Nothing to change: send tags, description, sensitivity, reviewBy or reviewEveryDays',
    );
  }
  return changes;
}

/**
 * PATCH nodes/meta: sets the given fields, null clears. Tags and description need edit (person or agent);
 * sensitivity and review dates need manage and a person. All or nothing. The node's updatedAt stays. A key
 * without read scope gets back only what it sent.
 */
export async function updateNodeMeta(
  ctx: Ctx,
  caller: Caller,
  input: { path: string } & MetaPatch,
): Promise<NodeMetaDetail> {
  requireScope(caller, 'write');
  const path = metaPath(input.path);
  requirePath(caller, path);
  const changes = changesOf(input);
  const needsManage = changes.fields.some((field) => MANAGE_FIELDS.includes(field));
  if (needsManage) {
    requirePerson(caller); // the label and the review dates are a person's call
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    const node = await liveNode(tx, caller, path);
    await (needsManage ? assertCanManage : assertCanWrite)(tx, caller, node.id);
    const values: MetaValues = {};
    if (changes.tags !== undefined) values.tags = changes.tags;
    if (changes.description !== undefined) {
      values.descriptionEnc =
        changes.description === null
          ? null
          : await encryptField(
              tx,
              ctx,
              caller.workspaceId,
              DESCRIPTION,
              node.id,
              changes.description,
            );
    }
    if (changes.sensitivity !== undefined) values.sensitivity = changes.sensitivity;
    if (changes.reviewBy !== undefined) values.reviewBy = changes.reviewBy;
    if (changes.reviewEveryDays !== undefined) values.reviewEveryDays = changes.reviewEveryDays;
    const { inherited } = await loadMeta(tx, node);
    const own = await upsertMeta(tx, caller, node, values);
    const level = await levelOn(tx, caller, node);
    const detail = await toDetail(
      tx,
      ctx,
      caller,
      node,
      level,
      own,
      await shownCadence(tx, node, own, inherited),
    );
    await recordAudit(tx, caller, {
      action: 'node.meta.update',
      resourceKind: node.kind,
      resourceId: node.id,
      detail: { fields: changes.fields }, // names only, never a value
    });
    // A key that may write and not read is refused GET nodes/meta, so here it gets back what it
    // sent and nothing stored (DEV-38181). It is an agent's key: tags and a description are all
    // it can send.
    if (!caller.scopes.includes('read')) {
      return {
        ...detail,
        tags: changes.tags ?? [],
        description: changes.description ?? null,
        sensitivity: null,
        reviewBy: null,
        reviewEveryDays: null,
        reviewEvery: null,
        reviewedAt: null,
        reviewedBy: null,
      };
    }
    return detail;
  });
}

/**
 * The cadence days that apply: the node's own or the nearest folder's, or null. A definer
 * (106-review-cadence.sql), so a restricted folder the caller cannot see counts.
 */
async function reviewCadence(tx: Tx, node: NodeRow): Promise<number | null> {
  const [row] = await tx.execute<{ days: number | null }>(
    sql`select review_cadence(${node.id}::uuid) as days`,
  );
  return row?.days ?? null;
}

/**
 * The cadence to show. review_cadence counts unseen folders; when its days differ from the visible ones, the
 * source's path is not the caller's: null.
 */
async function shownCadence(
  tx: Tx,
  node: NodeRow,
  own: MetaRow | undefined,
  inherited: Cadence,
): Promise<Cadence> {
  const cadence = cadenceOf(node, own, inherited);
  return cadence && (await reviewCadence(tx, node)) === cadence.days ? cadence : null;
}

/**
 * POST nodes/reviewed: a person with edit marks it reviewed. The review date becomes today (UTC) plus the
 * applying cadence, also from a folder they cannot see, else cleared.
 */
export async function markReviewed(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<NodeMetaDetail> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const path = metaPath(input.path);
  requirePath(caller, path);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    const node = await liveNode(tx, caller, path);
    await assertCanWrite(tx, caller, node.id);
    const before = await loadMeta(tx, node);
    const cadence = cadenceOf(node, before.own, before.inherited);
    const days = await reviewCadence(tx, node);
    const reviewBy = days ? sql`${TODAY} + ${days}::int` : null;
    const own = await upsertMeta(tx, caller, node, {
      reviewedAt: sql`now()`,
      reviewedBy: caller.principalId,
      reviewBy,
    });
    const level = await levelOn(tx, caller, node);
    const shown = cadence && cadence.days === days ? cadence : null; // as shownCadence answers
    const detail = await toDetail(tx, ctx, caller, node, level, own, shown);
    await recordAudit(tx, caller, {
      action: 'node.reviewed',
      resourceKind: node.kind,
      resourceId: node.id,
      detail: {},
    });
    return detail;
  });
}
