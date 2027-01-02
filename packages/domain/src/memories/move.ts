import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { type AccessKeys, pendingKeys, queueAccessCheck } from '../access-rules/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { searchDocument } from '../chunks/context.ts';
import { enqueueChunk } from '../chunks/index.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive, decryptField, encryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { liftTier } from '../loop/save.ts';
import { assertPrivateAllowed, findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Memory, SaveVector, SourceTier } from '../types.ts';
import { restatedForgets } from './forgotten-check.ts';
import { dedupeKey, memoryScope, readableKeySets } from './keys.ts';
import { supersedeDuplicate } from './merge-pair.ts';
import { isUuid, visibleTo } from './shape.ts';
import { findLive, lockKey, ownPrincipals, ownSaveIn, queueChunks } from './store.ts';

/** The most memories one call moves or archives: one transaction, as the route's schema says. */
export const MOVE_MAX = 200;

export type MoveSkipReason =
  | 'not_found'
  | 'forbidden'
  | 'forgotten'
  | 'same_folder'
  | 'refused'
  | 'elsewhere';
export type MoveResult = {
  /** Memories now in the destination. */
  moved: number;
  /** Memories retired into one that already said the same there. */
  merged: number;
  /** The ids left as they were, in the order given, each with why. */
  skipped: { id: string; reason: MoveSkipReason }[];
};

/**
 * The ids of a move or an archive, each once, in order: 1 to MOVE_MAX strings. The route's schema
 * refuses others first; an MCP or direct caller reaches the check here.
 */
export function batchIds(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > MOVE_MAX ||
    ids.some((id) => typeof id !== 'string')
  ) {
    throw new DomainError('invalid_request', `ids is 1 to ${MOVE_MAX} memory ids`);
  }
  return [...new Set(ids as string[])];
}

/** A list of ids as a uuid[] value: Postgres refuses an array[] with no elements. */
export const uuidArray = (ids: string[]): SQL =>
  ids.length === 0
    ? sql`'{}'::uuid[]`
    : sql`array[${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}]::uuid[]`;

/**
 * The folder a move or an archive names as `from`, by id: null when missing, hidden from the caller
 * or a file, so every id answers elsewhere and nobody learns whether it exists. One outside a key's
 * path prefix is not refused: a memory there answers not_found first.
 */
export async function fromFolder(tx: Tx, caller: Caller, from: unknown): Promise<string | null> {
  const path = typeof from === 'string' ? normalizePath(from) : '';
  if (path === '') throw new DomainError('invalid_request', 'from is a folder path');
  const node = await findNode(tx, caller, path);
  return node && node.kind !== 'file' ? node.id : null;
}

/**
 * Whether a memory is still where the caller planned it: live and directly in `from`. Read under the
 * memory's row lock.
 */
export function stillIn(
  from: string | null,
  row: { folder_node_id: string | null; status: Memory['status']; open: boolean },
): boolean {
  return (
    from !== null &&
    row.folder_node_id === from &&
    row.open &&
    (row.status === 'unreviewed' || row.status === 'accepted')
  );
}

/** The memory's folder is the key's prefix or under it; a memory with no folder is outside every prefix. */
export function insidePrefix(caller: Caller, path: string | null): boolean {
  const prefix = caller.pathPrefix?.replace(/(?<!\/)\/+$/, '') || null;
  if (prefix === null) return true;
  return path !== null && (path === prefix || path.startsWith(`${prefix}/`));
}

type Seen = {
  id: string;
  folder_node_id: string | null;
  owner_principal_id: string | null;
  status: Memory['status'];
  open: boolean; // valid_to is null
  dedupe_key: string;
  access_keys: AccessKeys;
  kind: string | null;
  text_enc: Uint8Array;
  path: string | null;
  /** The folder is shared (visibility workspace): not a person's own, and not a private memory. */
  shared: boolean;
};
type Locked = {
  id: string;
  folder_node_id: string | null;
  owner_principal_id: string | null;
  status: Memory['status'];
  open: boolean;
  dedupe_key: string;
  tier: number;
  source_item_id: string | null;
  cited: boolean;
  decided_by: string | null;
  decided_at: string | null;
};
type Quote = {
  id: string;
  source_item_id: string;
  quote_enc: Uint8Array;
  person_turn: boolean;
  source_tier: number | null;
  readable: boolean;
};
/** A memory that holds a dedupe key in the destination: one already there, or one this call moves in. */
type Holder = { id: string; tier: number };
/** A merge: `drop` is retired into `keep`, which takes its quotes, its tier and its review. */
type Merge = { drop: Seen; at: Locked; keep: string; quotes: Quote[]; ownSource: string | null };

const changed = () =>
  new DomainError('conflict', 'A memory changed while it was being moved. Try again.');

/**
 * A deadlock or serialization failure in a move or an archive wrote nothing, so the same call sent
 * again is read as things are then: 409 conflict, which the CLI and web app send again, not 503.
 * A move's quote copy can meet a source delete that takes the same rows the other way round.
 */
export async function conflictOnDeadlock<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = pgErrorCode(error);
    if (code === '40P01' || code === '40001') {
      throw new DomainError(
        'conflict',
        'The memories changed while they were being changed here. Try again.',
      );
    }
    throw error;
  }
}

/**
 * POST memories/move: files up to MOVE_MAX memories into the folder `to`, in one transaction. A
 * memory's readers are its folder's, so a move changes who reads it. Needs the remember scope and
 * write access on the destination (else the whole call fails: 404 unseen, 403 read only). Then each
 * memory is taken or skipped on its own:
 * - `not_found`: unreadable, outside the key's path prefix, retired or rejected;
 * - `same_folder`: already there;
 * - `forbidden`: no write access where it is; or the move adds readers the caller may not add (a
 *   person needs manage there, an agent the workspace's agentsMayWiden); or a shared memory with
 *   someone else's save would go to a private folder, where nobody else could see or move it back;
 *   or a merge would copy a quote from a source the caller cannot read;
 * - `refused`: the dream pass's merge rules refuse the merge (untrusted with trusted, or a memory an
 *   applied change cites). Before a `forbidden` for widening or a quote: everyone gets this answer;
 * - `forgotten`: its text restates what was forgotten in the destination: a forget sticks;
 * - `elsewhere`: `from` is given and the memory is not live and directly in it.
 * With an active access rule a memory moved from a private place into a shared folder waits for its
 * check like a new one; between shared folders its keys stay.
 * It takes the destination's dedupe key. When a live memory there holds it, the moved one merges
 * into it as the dream pass merges two: that one stays with every quote and the stronger tier and
 * acceptance, the moved one is retired for a restore (no forget), a `duplicate` link joins them.
 * Chunks and vectors follow with no new embedding; loop targets are picked anew. The destination's
 * dream resume point stays.
 * Locks: the dedupe keys, in order, then the memories in id order, as forget, restore and the loop's
 * merge take them. A memory that changed before its lock ends the call with 409 conflict.
 */
export async function moveMemories(
  ctx: Ctx,
  caller: Caller,
  input: { ids: string[]; to: string; from?: string },
): Promise<MoveResult> {
  requireScope(caller, 'remember');
  const asked = batchIds(input.ids);
  const toPath = typeof input.to === 'string' ? normalizePath(input.to) : '';
  if (toPath === '') {
    throw new DomainError('invalid_request', 'to is a folder path');
  }
  assertPrivateAllowed(caller, toPath);
  requirePath(caller, toPath);
  const workspaceId = caller.workspaceId;
  const reasons = new Map<string, MoveSkipReason>();
  const real = asked.filter((id) => {
    if (!isUuid(id)) reasons.set(id, 'not_found');
    return isUuid(id);
  });

  const done = await conflictOnDeadlock(() =>
    withPrincipal(ctx.db, caller, async (tx) => {
      await assertKeyActive(tx, workspaceId);
      const dest = await findNode(tx, caller, toPath);
      if (!dest || dest.kind === 'file') {
        throw await pathNotFound(tx, caller, toPath, `No such folder: ${toPath}`);
      }
      await assertCanWrite(tx, caller, dest.id);
      const planned = input.from !== undefined;
      const fromId = planned ? await fromFolder(tx, caller, input.from) : null;

      // 1. What the caller can read of the ids, not locked yet: a memory's keys must be locked
      //    before its row, and the keys come from its text.
      const seen =
        real.length === 0
          ? []
          : await tx.execute<Seen>(sql`
            select m.id, m.folder_node_id, m.owner_principal_id, m.status, m.valid_to is null as open,
                   m.dedupe_key, m.access_keys, m.kind, m.text_enc, n.path,
                   coalesce(n.visibility = 'workspace', false) as shared
              from memories m left join nodes n on n.id = m.folder_node_id
             where m.workspace_id = ${workspaceId} and m.id = any (${uuidArray(real)})
               and ${visibleTo(caller)}
               and (m.folder_node_id is null or n.deleted_at is null)`);
      const byId = new Map([...seen].map((row) => [row.id, row]));
      const places = await sourcePlaces(tx, caller, dest.id, [...seen]);
      let candidates: Seen[] = [];
      // The candidates whose move widens their readers and the caller may not widen: forbidden in
      // step 4, after what no caller may do (refused), so nobody is sent to ask for a right that
      // would change nothing.
      const widening = new Set<string>();
      for (const id of real) {
        const row = byId.get(id);
        // Write where it is comes first, then `from`; whether it widens is read from where it is,
        // which matters only once it is where the caller planned it.
        const refusal =
          row && row.folder_node_id !== dest.id ? places.get(placeOf(row)) : undefined;
        const reason: MoveSkipReason | undefined =
          !row ||
          !insidePrefix(caller, row.path) ||
          row.status === 'retired' ||
          row.status === 'rejected'
            ? 'not_found'
            : refusal === 'write'
              ? 'forbidden'
              : planned && !stillIn(fromId, row)
                ? 'elsewhere'
                : row.folder_node_id === dest.id
                  ? 'same_folder'
                  : undefined;
        if (reason) reasons.set(id, reason);
        else if (row) {
          candidates.push(row);
          if (refusal === 'widen') widening.add(row.id);
        }
      }

      // 2. Each candidate's text and the key it would hold in the destination.
      const texts =
        candidates.length === 0
          ? new Map<string, string>()
          : await withFieldDecrypter(
              tx,
              ctx,
              workspaceId,
              (decrypt) =>
                new Map(
                  candidates.map((row) => [
                    row.id,
                    decrypt('memories.text_enc', row.id, row.text_enc),
                  ]),
                ),
            );
      const waits = await pendingKeys(tx, caller, dest.id);
      const newKeys = new Map<string, string>();
      for (const row of candidates) {
        const text = texts.get(row.id) as string;
        const keys = dest.visibility === 'private' ? null : row.shared ? row.access_keys : waits;
        const scope = memoryScope(dest.id, null, keys);
        newKeys.set(row.id, await dedupeKey(tx, ctx, workspaceId, scope, text));
      }

      // 3. The locks: keys first, in order, then rows in id order.
      const keys = new Set<string>();
      for (const row of candidates) {
        keys.add(row.dedupe_key);
        keys.add(newKeys.get(row.id) as string);
      }
      for (const key of [...keys].sort()) await lockKey(tx, key);
      // A live memory holds its key; an archived one gave it up and merges with nothing.
      const holdsKey = (row: { status: Memory['status']; open: boolean }) =>
        row.open && row.status !== 'archived';
      const twins = new Map<string, string>(); // the destination's key -> the live memory holding it
      for (const row of candidates) {
        const key = newKeys.get(row.id) as string;
        if (!holdsKey(row) || twins.has(key)) continue;
        const twin = await findLive(tx, caller, key);
        if (twin) twins.set(key, twin);
      }
      const lockIds = [...new Set([...candidates.map((row) => row.id), ...twins.values()])];
      const locked =
        lockIds.length === 0
          ? []
          : await tx.execute<Locked>(sql`
            select m.id, m.folder_node_id, m.owner_principal_id, m.status, m.valid_to is null as open,
                   m.dedupe_key, coalesce(m.source_tier, 4)::int as tier, m.source_item_id,
                   m.decided_by, m.decided_at::text as decided_at,
                   exists (select 1 from memory_targets t
                            where t.workspace_id = m.workspace_id and t.memory_id = m.id
                              and t.state = 'cited') as cited
              from memories m
             where m.workspace_id = ${workspaceId} and m.id = any (${uuidArray(lockIds)})
             order by m.id
               for update of m`);
      const now = new Map([...locked].map((row) => [row.id, row]));
      // With `from`, a memory another call moved or archived while this one waited for its row is
      // left where that call put it, not refused as a change: the plan no longer holds for it.
      if (planned) {
        candidates = candidates.filter((row) => {
          const at = now.get(row.id);
          if (!at || stillIn(fromId, at)) return true;
          reasons.set(row.id, 'elsewhere');
          return false;
        });
      }
      for (const row of candidates) {
        const at = now.get(row.id);
        if (
          !at ||
          at.folder_node_id !== row.folder_node_id ||
          at.owner_principal_id !== row.owner_principal_id ||
          at.status !== row.status ||
          at.open !== row.open ||
          at.dedupe_key !== row.dedupe_key
        ) {
          throw changed();
        }
      }
      const holders = new Map<string, Holder>();
      const wanted = new Set(candidates.map((row) => newKeys.get(row.id)));
      for (const [key, id] of twins) {
        if (!wanted.has(key)) continue; // its memory went elsewhere
        const at = now.get(id);
        if (!at || !holdsKey(at) || at.dedupe_key !== key || at.folder_node_id !== dest.id) {
          throw changed();
        }
        holders.set(key, { id, tier: at.tier });
      }
      // A private folder (me/...) is read by one person, so a shared memory goes there only when nobody
      // else's save is in it. Read under the row locks: a quote's foreign key waits for them, so no save
      // joins between this read and the move.
      const othersSaved =
        dest.visibility === 'private'
          ? await savedByOthers(
              tx,
              caller,
              candidates.filter((row) => row.shared).map((row) => row.id),
            )
          : new Set<string>();

      // 4. Each candidate: forgotten in the destination, merged into the holder of its key, or moved.
      const vectors = await storedVectors(
        tx,
        workspaceId,
        candidates.map((row) => row.id),
      );
      const destPlace = { folderNodeId: dest.id, ownerPrincipalId: null };
      const sets = await readableKeySets(tx, caller, destPlace);
      const moving: Seen[] = [];
      const merges: Merge[] = [];
      for (const row of candidates) {
        if (othersSaved.has(row.id)) {
          reasons.set(row.id, 'forbidden');
          continue;
        }
        const key = newKeys.get(row.id) as string;
        const text = texts.get(row.id) as string;
        const at = now.get(row.id) as Locked;
        let forgotten = false;
        for (const vector of vectors.get(row.id) ?? [null]) {
          const restated = await restatedForgets(tx, ctx, caller, destPlace, sets, vector, text);
          // Its own forget was undone when it came back: only another memory's counts.
          if (restated.some((id) => id !== row.id)) {
            forgotten = true;
            break;
          }
        }
        if (forgotten) {
          reasons.set(row.id, 'forgotten');
          continue;
        }
        const holder = holdsKey(row) ? holders.get(key) : undefined;
        if (!holdsKey(row) || !holder) {
          // One that stays is no holder: a later one of its text moves in its place.
          if (widening.has(row.id)) {
            reasons.set(row.id, 'forbidden');
            continue;
          }
          if (holdsKey(row)) holders.set(key, { id: row.id, tier: at.tier });
          moving.push(row);
          continue;
        }
        // The dream merge's rules (sameTrust, cited) first: refused, not forbidden, as no caller
        // and no second try makes these merge. Then a widening the caller may not make, and a
        // quote only from a source the caller reads.
        if ((at.tier === 6) !== (holder.tier === 6) || at.cited) {
          reasons.set(row.id, 'refused');
          continue;
        }
        if (widening.has(row.id)) {
          reasons.set(row.id, 'forbidden');
          continue;
        }
        const quotes = [
          ...(await tx.execute<Quote>(sql`
          select e.id, e.source_item_id, e.quote_enc, e.person_turn, e.source_tier,
                 exists (select 1 from source_items s where s.id = e.source_item_id) as readable
            from memory_evidence e
           where e.workspace_id = ${workspaceId} and e.memory_id = ${row.id}
           order by e.created_at, e.id`)),
        ];
        const ownSource =
          at.source_item_id && !quotes.some((quote) => quote.source_item_id === at.source_item_id)
            ? at.source_item_id
            : null;
        const ownReadable =
          ownSource === null ||
          (await tx.execute(sql`select 1 from source_items s where s.id = ${ownSource}`)).length >
            0;
        // A quote from a source the caller cannot read: someone who reads it can make this merge.
        if (!ownReadable || quotes.some((quote) => !quote.readable)) {
          reasons.set(row.id, 'forbidden');
          continue;
        }
        merges.push({ drop: row, at, keep: holder.id, quotes, ownSource });
        // The holder now speaks for both: a later twin of this call meets the stronger tier.
        holder.tier = Math.min(holder.tier, at.tier);
      }

      // 5. The merges: quotes to the survivor, the other retired with no forget, the two linked.
      for (const merge of merges) {
        for (const quote of merge.quotes) {
          const said = await decryptField(
            tx,
            ctx,
            workspaceId,
            'memory_evidence.quote_enc',
            quote.id,
            quote.quote_enc,
          );
          await copyQuote(tx, ctx, workspaceId, merge.keep, {
            sourceItemId: quote.source_item_id,
            quote: said,
            personTurn: quote.person_turn,
            sourceTier: quote.source_tier,
          });
        }
        if (merge.ownSource) {
          // A saved memory: its words are the quote, with no tier, so delete_source reads its source's.
          await copyQuote(tx, ctx, workspaceId, merge.keep, {
            sourceItemId: merge.ownSource,
            quote: texts.get(merge.drop.id) as string,
            personTurn: false,
            sourceTier: null,
          });
        }
        await keepTheStronger(tx, workspaceId, merge);
      }
      if (merges.length > 0) {
        await tx.execute(sql`select set_config('app.move_merge', 'on', true)`);
        await tx.execute(sql`
        update memories set prior_status = status, status = 'retired', valid_to = now()
         where workspace_id = ${workspaceId}
           and id = any (${uuidArray(merges.map((merge) => merge.drop.id))})`);
        await tx.execute(sql`select set_config('app.move_merge', '', true)`);
        for (const merge of merges) {
          await supersedeDuplicate(tx, workspaceId, caller.principalId, merge.keep, merge.drop.id);
        }
      }

      // 6. The move itself, one statement, so the counts take one row a place (345-memory-counts.sql),
      //    then the search rows and the loop's targets.
      let rechunk: string[] = [];
      if (moving.length > 0) {
        await tx.execute(sql`
        update memories m
           set folder_node_id = ${dest.id}, owner_principal_id = null, dedupe_key = v.key
          from (values ${sql.join(
            moving.map((row) => sql`(${row.id}::uuid, ${newKeys.get(row.id) as string})`),
            sql`, `,
          )}) as v(id, key)
         where m.workspace_id = ${workspaceId} and m.id = v.id`);
        rechunk = await followChunks(tx, ctx, workspaceId, dest.path, moving);
      }

      // 7. The events: each merge on the memory it retired, as the dream pass records it (a restore
      //    reads `into`), then the move.
      for (const merge of merges) {
        await recordAudit(tx, caller, {
          action: 'memory.merge',
          resourceKind: 'memory',
          resourceId: merge.drop.id,
          detail: { into: merge.keep, move: true },
        });
      }
      const from = [
        ...new Set(
          [...moving, ...merges.map((merge) => merge.drop)].map((row) => row.folder_node_id),
        ),
      ];
      await recordAudit(tx, caller, {
        action: 'memory.move',
        resourceKind: 'folder',
        resourceId: dest.id,
        detail: {
          moved: moving.length,
          merged: merges.length,
          skipped: reasons.size,
          to: dest.id,
          // The folders they left; `private` stands for memories that had none.
          from: from.map((folder) => folder ?? 'private'),
        },
      });
      return {
        moved: moving.length,
        merged: merges.map((merge) => merge.drop.id),
        rechunk,
        unchecked: waits ? moving.filter((row) => !row.shared).map((row) => row.id) : [],
      };
    }),
  );

  // After the commit: the chunk job drops a retired memory's chunks, and indexes a moved memory
  // that had no chunk yet or got one while it moved (chunks/index-owner.ts).
  await queueChunks(ctx, workspaceId, done.merged);
  for (const ownerId of done.rechunk) {
    try {
      await enqueueChunk(ctx, { workspaceId, ownerKind: 'memory', ownerId, force: true });
    } catch (error) {
      log.warn('Could not queue chunking', { name: (error as Error).name });
    }
  }
  for (const id of done.unchecked) await queueAccessCheck(ctx, workspaceId, id);
  return {
    moved: done.moved,
    merged: done.merged.length,
    skipped: asked.flatMap((id) => {
      const reason = reasons.get(id);
      return reason ? [{ id, reason }] : [];
    }),
  };
}

/** Where a memory is, as one string: its folder, or its private owner. */
const placeOf = (row: { folder_node_id: string | null; owner_principal_id: string | null }) =>
  memoryScope(row.folder_node_id, row.owner_principal_id);

/**
 * For each place the memories are in, why the caller may not move one out of it to `destId`:
 * `write` (it may not write there) or `widen` (the move adds readers it may not add). A memory with
 * no folder is the caller's own, read by its owner alone.
 */
async function sourcePlaces(
  tx: Tx,
  caller: Caller,
  destId: string,
  rows: Seen[],
): Promise<Map<string, 'write' | 'widen'>> {
  const refused = new Map<string, 'write' | 'widen'>();
  let agentsMayWiden: boolean | null = null;
  const checked = new Set<string>();
  for (const row of rows) {
    const place = placeOf(row);
    if (checked.has(place) || row.folder_node_id === destId) continue;
    checked.add(place);
    const [access] = await tx.execute<{ level: string | null; widens: boolean }>(
      row.folder_node_id
        ? sql`select node_access(${row.folder_node_id}::uuid) as level,
                     not (readers_of(${destId}::uuid) <@ readers_of(${row.folder_node_id}::uuid)) as widens`
        : sql`select 'manage' as level,
                     not (readers_of(${destId}::uuid) <@ array[${row.owner_principal_id}]::uuid[]) as widens`,
    );
    if (access?.level !== 'edit' && access?.level !== 'manage') {
      refused.set(place, 'write');
      continue;
    }
    if (!access.widens) continue;
    if (caller.kind === 'agent') {
      if (agentsMayWiden === null) {
        const [workspace] = await tx.execute<{ on: boolean }>(
          sql`select agents_may_widen as on from workspaces where id = ${caller.workspaceId}`,
        );
        agentsMayWiden = workspace?.on === true;
      }
      if (!agentsMayWiden) refused.set(place, 'widen');
    } else if (access.level !== 'manage') {
      refused.set(place, 'widen');
    }
  }
  return refused;
}

/**
 * Of `ids`, memories of shared folders held locked, those someone other than the caller's own
 * principals saved. It is the caller's only when its author, or for a loop memory whom its source
 * was captured for, is one of them, and every quote from another source is too. A source that
 * records no saver, or one the caller cannot read, counts as someone else's.
 */
async function savedByOthers(tx: Tx, caller: Caller, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const mine = ownPrincipals(caller);
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id from memories m
      left join source_items own on own.workspace_id = m.workspace_id and own.id = m.source_item_id
     where m.workspace_id = ${caller.workspaceId} and m.id = any (${uuidArray(ids)})
       and not (
         ${ownSaveIn(mine)}
         and not exists (
           select 1 from memory_evidence e
             left join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
            where e.workspace_id = m.workspace_id and e.memory_id = m.id
              and e.source_item_id is distinct from m.source_item_id
              and not coalesce(coalesce(s.captured_by, s.owner_principal_id) in ${mine}, false)))`);
  return new Set(rows.map((row) => row.id));
}

/**
 * The memory that stays never ends weaker than the one it takes in: it gets that one's tier when
 * stronger, and its acceptance with who decided and when.
 */
async function keepTheStronger(tx: Tx, workspaceId: string, merge: Merge): Promise<void> {
  await liftTier(tx, workspaceId, merge.keep, merge.at.tier as SourceTier);
  if (merge.at.status !== 'accepted') return;
  await tx.execute(sql`
    update memories
       set status = 'accepted', decided_by = ${merge.at.decided_by},
           decided_at = ${merge.at.decided_at}::timestamptz
     where workspace_id = ${workspaceId} and id = ${merge.keep} and status = 'unreviewed'`);
}

/** Each memory's stored vectors, by memory: what the forgotten check compares (restore.ts reads them so). */
async function storedVectors(
  tx: Tx,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, SaveVector[]>> {
  const vectors = new Map<string, SaveVector[]>();
  if (ids.length === 0) return vectors;
  const rows = await tx.execute<{ owner_id: string; model_id: string; embedding: string }>(sql`
    select c.owner_id, e.model_id, e.embedding::text as embedding
      from chunks c
      join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
     where c.workspace_id = ${workspaceId} and c.owner_kind = 'memory'
       and c.owner_id = any (${uuidArray(ids)}) and e.embedding is not null`);
  for (const row of rows) {
    const list = vectors.get(row.owner_id) ?? [];
    list.push({ modelId: row.model_id, embedding: JSON.parse(row.embedding) as number[] });
    vectors.set(row.owner_id, list);
  }
  return vectors;
}

/**
 * One quote copied to the memory that stays, encrypted for its new row; for a source it already has,
 * the quote takes the stronger tier. The API role may insert it on a memory the caller may write.
 */
async function copyQuote(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  memoryId: string,
  quote: { sourceItemId: string; quote: string; personTurn: boolean; sourceTier: number | null },
): Promise<void> {
  const id = randomUUID();
  const quoteEnc = Buffer.from(
    await encryptField(tx, ctx, workspaceId, 'memory_evidence.quote_enc', id, quote.quote),
  );
  await tx.execute(sql`
    insert into memory_evidence
      (id, workspace_id, memory_id, source_item_id, quote_enc, person_turn, source_tier)
    values (${id}, ${workspaceId}, ${memoryId}, ${quote.sourceItemId}, ${quoteEnc},
            ${quote.personTurn}, ${quote.sourceTier})
    on conflict (memory_id, source_item_id) do update set source_tier = excluded.source_tier
     where excluded.source_tier < coalesce(memory_evidence.source_tier, 7)`);
}

/**
 * The moved memories' chunks follow them, with the full-text document rewritten for the new folder's
 * words (memories_moved). Answers the memories the chunk job must index.
 */
async function followChunks(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  destPath: string,
  moving: Seen[],
): Promise<string[]> {
  const ids = moving.map((row) => row.id);
  const kinds = new Map(moving.map((row) => [row.id, row.kind]));
  const chunks = await tx.execute<{ id: string; owner_id: string; text_enc: Uint8Array }>(sql`
    select c.id, c.owner_id, c.text_enc from chunks c
     where c.workspace_id = ${workspaceId} and c.owner_kind = 'memory'
       and c.owner_id = any (${uuidArray(ids)})`);
  const documents =
    chunks.length === 0
      ? []
      : await withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
          chunks.map((chunk) =>
            searchDocument(
              {
                kind: 'memory',
                path: destPath,
                title: null,
                memoryKind: kinds.get(chunk.owner_id) ?? null,
              },
              decrypt('chunks.text_enc', chunk.id, chunk.text_enc),
            ),
          ),
        );
  const texts =
    documents.length === 0
      ? sql`'{}'::text[]`
      : sql`array[${sql.join(
          documents.map((document) => sql`${document}`),
          sql`, `,
        )}]::text[]`;
  const rows = await tx.execute<{ id: string }>(sql`
    select memories_moved(${uuidArray(ids)}, ${uuidArray(chunks.map((chunk) => chunk.id))},
                          ${texts}) as id`);
  return rows.map((row) => row.id);
}
