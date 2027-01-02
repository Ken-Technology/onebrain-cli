import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { pendingKeys, queueAccessCheck } from '../access-rules/queue.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { routeSave } from '../folder-map/route.ts';
import type { Routed } from '../folder-map/types.ts';
import { liftTier } from '../loop/save.ts';
import { type RedactionKind, redact } from '../redaction/index.ts';
import { attachConfidence, attachNewConfidence } from '../salience/attach.ts';
import { tierFor } from '../salience/tier.ts';
import { assertSameAnswer, checkingSaves } from '../save-parity.ts';
import {
  assertHasPrivate,
  assertPrivateAllowed,
  findNode,
  isPrivatePath,
  isWorkspaceAgent,
  normalizePath,
} from '../tree/nodes.ts';
import { detectInstructions } from '../trust/detect.ts';
import type {
  Ctx,
  Memory,
  Ref,
  RememberInput,
  RememberResult,
  SavePlace,
  SaveVector,
  SourceTier,
  VerifyState,
} from '../types.ts';
import { queueVerify } from '../verify/queue.ts';
import { type Duplicate, findDuplicate, linkDuplicate, mergeDuplicate } from './dedupe.ts';
import { embedForSave } from './embed-save.ts';
import { checkForgotten } from './forgotten-check.ts';
import {
  dedupeKey,
  dedupeKeys,
  memoryScope,
  readableKeySets,
  savedBy,
  sourceHash,
} from './keys.ts';
import { savedKind } from './kind.ts';
import { knownInFile, screenSave } from './precision.ts';
import { loadMemory, type Written, writtenMemory } from './shape.ts';
import {
  findReadable,
  insertMemory,
  insertSource,
  lockKey,
  ownPrincipals,
  ownSaveIn,
  queueChunks,
  storeSource,
} from './store.ts';

const SOURCE_KINDS = ['agent_save', 'import'];

/**
 * A memory that was there before the call, as a write answers it to a key without the read scope:
 * what the write did, the words it sent (`sent`) and its own and its person's name, as for a new
 * memory. The stored text and source stay out, and anyone else is 'unknown'.
 */
export function withoutRead(caller: Caller, memory: Memory, sent = ''): Memory {
  if (caller.scopes.includes('read')) return memory;
  const named = (ref: Ref): Ref =>
    ref.id === caller.principalId || ref.id === caller.actsAs
      ? ref
      : { id: ref.id, displayName: 'unknown' };
  return {
    ...memory,
    text: sent,
    source: null,
    author: named(memory.author),
    onBehalfOf: memory.onBehalfOf && named(memory.onBehalfOf),
    decidedBy: memory.decidedBy && named(memory.decidedBy),
  };
}

/**
 * POST memories: redacts the text, stores a source item and an unreviewed memory, queues chunking.
 * With a `folder` the memory is that folder's; with none it is private to the person the caller acts
 * for. The same normalized text in the same place returns the existing memory (`created` false);
 * when that lifts its tier or it names the caller's people nowhere yet, the save is kept as a source
 * of its own and quoted, so a move into a private folder sees that someone else saved it too. A
 * source's hash names whom its saver acts for, so one row never holds two savers' saves. Untrusted
 * text (tier 6) is never evidence of trusted (D7). A save is tiered by who made it (D6); an agent's
 * waits for its check (D7).
 * The folder map's router (folder-map/route.ts) places a save that names the landing folder, or that
 * names none and is not private and asks for `visibility: 'workspace'` or whose caller has no
 * private place. A private save, an import and another named folder are never routed. It picks by
 * similarity, with the vector the save already has, only folders the caller may write, before the
 * dedupe lock, so every check runs in the folder picked. A memory the router placed is noted in
 * memory_routes, so tuning never counts its own picks.
 * With an active access rule a new memory in a shared folder waits for its check. Words of a memory
 * hidden from the caller are saved as if it did not exist: the dedupe key holds the access keys.
 */
export async function remember(
  ctx: Ctx,
  caller: Caller,
  input: RememberInput,
): Promise<RememberResult> {
  requireScope(caller, 'remember');
  if (input.text.trim() === '') {
    throw new DomainError('invalid_request', 'A memory needs text');
  }
  const { text, found } = redact(input.text.trim());

  // The source's kind, not the memory's: that one is memoryKind.
  const sourceKind = input.source?.kind ?? 'agent_save';
  if (!SOURCE_KINDS.includes(sourceKind)) {
    throw new DomainError('invalid_request', `A memory source is ${SOURCE_KINDS.join(' or ')}`);
  }
  // An import is never routed: a person aimed it at a folder in bulk (onebrain import).
  const routable = sourceKind !== 'import';
  let folderPath = input.folder === undefined ? '' : normalizePath(input.folder);
  // A save that names no folder and is not private: the router's, where the workspace has a map.
  const unplaced =
    routable &&
    folderPath === '' &&
    input.visibility !== 'private' &&
    (input.visibility === 'workspace' || isWorkspaceAgent(caller));
  if (folderPath !== '') {
    if (input.visibility === 'private' && !isPrivatePath(folderPath)) {
      throw new DomainError('invalid_request', 'Private files live under me/');
    }
    if (input.visibility === 'workspace' && isPrivatePath(folderPath)) {
      throw new DomainError('invalid_request', 'Everything under me/ is private');
    }
  }
  if (!unplaced) {
    // With no folder the memory is private to the caller's actsAs: a workspace agent has none.
    if (folderPath === '') assertHasPrivate(caller);
    else assertPrivateAllowed(caller, folderPath);
    requirePath(caller, folderPath);
  }
  // The source ref is free text too: a pasted secret in it would sit in the database and backups.
  const ref = typeof input.source?.ref === 'string' ? redact(input.source.ref) : null;
  for (const [kind, count] of Object.entries(ref?.found ?? {}) as [RedactionKind, number][]) {
    found[kind] = (found[kind] ?? 0) + count;
  }

  const validFrom = input.validFrom ? new Date(input.validFrom) : new Date();
  if (Number.isNaN(validFrom.getTime())) {
    throw new DomainError('invalid_request', 'validFrom is not a date');
  }
  const memoryKind = savedKind(input.kind);
  const ready = await readySave(ctx, caller, text, sourceKind as 'agent_save' | 'import');
  const { tier, verifyState } = ready;

  let waits: string[] | null = null;
  const result: RememberResult = await withPrincipal(ctx.db, caller, async (tx) => {
    let folderNodeId: string | null = null;
    // The folder the memory lands in, as its answer names it (writtenMemory).
    let landed: Written['folder'] = null;
    if (folderPath !== '') {
      const folder = await findNode(tx, caller, folderPath);
      if (!folder || folder.kind === 'file') {
        throw await pathNotFound(tx, caller, folderPath, `No such folder: ${folderPath}`);
      }
      await assertCanWrite(tx, caller, folder.id);
      folderNodeId = folder.id;
      landed = folder;
    }
    // The router, before the dedupe lock: one statement, which answers no map unless the save
    // named the landing folder or no folder at all.
    let route: Routed | null = null;
    if (unplaced || (routable && folderNodeId !== null && !isPrivatePath(folderPath))) {
      const placed = await routeSave(tx, caller, { named: folderNodeId, vector: ready.vector });
      route = placed.routed;
      if (route) {
        folderNodeId = route.folderId;
        folderPath = route.path;
        // The router takes shared folders only (folder_route, packages/db/sql/361-folder-map.sql).
        landed = { id: route.folderId, path: route.path, visibility: 'workspace' };
      } else if (unplaced) {
        if (placed.map) {
          throw new DomainError(
            'forbidden',
            "You cannot write the landing folder of this workspace's folder map: name a folder you can write",
          );
        }
        // No map takes it: what a save with no folder was always told.
        if (input.visibility === 'workspace') {
          throw new DomainError('invalid_request', 'A shared memory needs a folder');
        }
        assertHasPrivate(caller);
      }
    }
    const how = route ? { route: route.route, folderId: route.folderId } : {};
    const placedBy = <M extends object>(memory: M) =>
      route ? { ...memory, routed: route.route } : memory;
    const ownerPrincipalId = folderNodeId ? null : caller.actsAs;
    waits = await pendingKeys(tx, caller, folderNodeId);
    const place: SavePlace = {
      folderNodeId,
      ownerPrincipalId,
      folderPath: folderPath === '' ? null : folderPath,
      accessKeys: waits,
    };
    // Sources are hashed by the place alone: insertSource keeps two savers' rows apart.
    const scope = memoryScope(folderNodeId, ownerPrincipalId);
    const keyed = memoryScope(folderNodeId, ownerPrincipalId, waits);
    const key = await dedupeKey(tx, ctx, caller.workspaceId, keyed, text);
    await lockKey(tx, key);

    const sets = await readableKeySets(tx, caller, place);
    const keys = await dedupeKeys(tx, ctx, caller.workspaceId, place, sets, text);
    const existing = await findReadable(tx, caller, keys, { hold: true });
    if (existing) {
      // The same words again lift the memory to the save's tier when stronger, and a trusted repeat frees
      // a quarantined one (D6, D7). Read with it, in one statement: whether the memory already names the
      // caller's people. An older lift of a person's agent hashed the agent itself (agentLift).
      const mine = ownPrincipals(caller);
      const agentLift =
        caller.principalId === caller.actsAs
          ? null
          : await sourceHash(tx, ctx, caller.workspaceId, savedBy(scope, caller.principalId), text);
      const [before] = await tx.execute<{ tier: number; own: string | null; known: boolean }>(sql`
        select coalesce(m.source_tier, 4)::int as tier, m.source_item_id as own,
               (${ownSaveIn(mine)}
                or exists (
                  select 1 from memory_evidence e
                    join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
                   where e.workspace_id = m.workspace_id and e.memory_id = m.id
                     and (coalesce(s.captured_by, s.owner_principal_id) in ${mine}
                          or s.content_hash = ${agentLift}))) as known
          from memories m
          left join source_items own on own.workspace_id = m.workspace_id and own.id = m.source_item_id
         where m.workspace_id = ${caller.workspaceId} and m.id = ${existing}`);
      await liftTier(tx, caller.workspaceId, existing, tier, text);
      const memory = await loadMemory(tx, ctx, caller, existing);
      if (!memory) {
        throw new DomainError('not_found', 'No such memory');
      }
      // A save that lifted it, or the first one by someone it names nowhere yet, is a source of its own,
      // quoted: deleting the weaker source then leaves the memory to it, and a move into a private folder
      // sees it. The saver's row is found by its hash; when it is the memory's own source, it takes the
      // stronger tier and is not quoted on itself. A retried save adds nothing.
      const lifted = (memory.sourceTier ?? 4) < (before?.tier ?? 4);
      const joins = before !== undefined && !before.known && (tier < 6 || before.tier === 6);
      let quoted: string | null = null;
      if (lifted || joins) {
        const sourceItemId = await insertSource(tx, ctx, caller, {
          kind: sourceKind,
          folderNodeId,
          ownerPrincipalId,
          externalRef: ref?.text ?? null,
          content: text,
          batchId: input.source?.batch ?? null,
        });
        if (
          sourceItemId !== before?.own &&
          (await mergeDuplicate(tx, ctx, caller, existing, sourceItemId, text))
        ) {
          quoted = sourceItemId;
        }
      }
      await attachConfidence(tx, [memory], new Date());
      await recordAudit(tx, caller, {
        action: 'memory.create',
        resourceKind: 'memory',
        resourceId: memory.id,
        detail: {
          ...(quoted ? { duplicate: true, sourceItemId: quoted } : { duplicate: true }),
          ...how,
        },
      });
      return { memory: placedBy(withoutRead(caller, memory, text)), created: false };
    }

    const duplicate = await checkSaveInPlace(tx, ctx, caller, place, ready, text);

    // A save that becomes evidence of a memory that already quotes this rewording from a source
    // stored by an older version (hashed by the place alone) reuses that source: a retry, or the
    // saver's next session, must not add a second source and quote with nobody new behind them.
    const quoted = duplicate?.sameId
      ? await quotedBefore(tx, ctx, caller, sourceKind, scope, text, duplicate.sameId)
      : null;
    const source =
      quoted === null
        ? await storeSource(tx, ctx, caller, {
            kind: sourceKind,
            folderNodeId,
            ownerPrincipalId,
            externalRef: ref?.text ?? null,
            content: text,
            batchId: input.source?.batch ?? null,
          })
        : { id: quoted, ref: null };
    const sourceItemId = source.id;
    if (duplicate?.sameId) {
      // The same statement in the same place: the save becomes evidence of that memory (D12).
      await mergeDuplicate(tx, ctx, caller, duplicate.sameId, sourceItemId, text);
      const merged = await loadMemory(tx, ctx, caller, duplicate.sameId);
      if (!merged) {
        throw new DomainError('not_found', 'No such memory');
      }
      await attachConfidence(tx, [merged], new Date());
      await recordAudit(tx, caller, {
        action: 'memory.merge',
        resourceKind: 'memory',
        resourceId: merged.id,
        detail: { sourceId: sourceItemId, ...how },
      });
      const joined = withoutRead(caller, { ...merged, merged: true }, text);
      return { memory: placedBy(joined), created: false, merged: true };
    }

    const id = await insertMemory(tx, ctx, caller, {
      text,
      folderNodeId,
      ownerPrincipalId,
      sourceItemId,
      dedupeKey: key,
      supersedesId: null,
      validFrom,
      kind: memoryKind,
      sourceTier: tier,
      verifyState,
    });
    const linkedTo = duplicate?.otherIds ?? [];
    if (linkedTo.length > 0) await linkDuplicate(tx, caller, id, linkedTo);
    // The answer is built from what was written, not read back: each read of the new row through
    // the read policy costs the caller's whole readable set (writtenMemory). A repeat
    // and a merge above answer a memory that was there before, so they read it.
    const memory = await writtenMemory(tx, caller, {
      id,
      text,
      folder: landed,
      validFrom,
      kind: memoryKind,
      source: { kind: sourceKind, ref: source.ref },
      sourceTier: tier,
      verifyState,
    });
    const now = new Date();
    attachNewConfidence(memory, now);
    if (checkingSaves()) {
      // In tests alone (save-parity.ts): the two reads this replaced, at the same
      // place, and the built answer must be theirs in every field.
      const read = await loadMemory(tx, ctx, caller, id);
      if (read) await attachConfidence(tx, [read], now);
      assertSameAnswer('remember', memory, read);
    }
    if (route) {
      await tx.execute(sql`
        insert into memory_routes (memory_id, workspace_id, folder_node_id, route)
        values (${id}, ${caller.workspaceId}, ${route.folderId}, ${route.route})`);
    }
    const redacted = Object.keys(found).length > 0 ? { redacted: found } : {};
    await recordAudit(tx, caller, {
      action: 'memory.create',
      resourceKind: 'memory',
      resourceId: id,
      detail: { sourceItemId, ...redacted, ...how },
    });
    // The source may be a row that an earlier save of these words left, with that save's ref
    // (storeSource): a key without the read scope is answered the ref it sent with this one.
    const sentRef = ref?.text ?? null;
    if (!caller.scopes.includes('read') && source.ref !== sentRef) {
      memory.source = { kind: sourceKind, ref: sentRef };
    }
    return {
      memory: placedBy(linkedTo.length > 0 ? { ...memory, linkedTo } : memory),
      created: true,
    };
  });

  if (result.created) {
    // After the commit, so the worker never looks for a memory that is not there yet.
    await queueChunks(ctx, caller.workspaceId, [result.memory.id], {
      bulk: sourceKind === 'import',
    });
    if (waits) await queueAccessCheck(ctx, caller.workspaceId, result.memory.id);
    // An import is not rate-limited: one job per memory would queue a check (and maybe a paid
    // call) for each and hold agents' own checks behind them. Its rows wait until someone is shown
    // them (loop/tick/queue-checks.ts).
    if (verifyState === 'waiting' && sourceKind !== 'import') {
      await queueVerify(ctx, caller.workspaceId, result.memory.id);
    }
  }
  return result;
}

/** What a save carries into its transaction: its tier, whether it waits for its check, its vector. */
export type ReadySave = {
  tier: SourceTier;
  verifyState: VerifyState | null;
  vector: SaveVector | null;
};

/**
 * A save's checks before its transaction: the tier (D6), the phrasing rules (D14) and the vector.
 * remember and a correction made through forget both start here.
 */
export async function readySave(
  ctx: Ctx,
  caller: Caller,
  text: string,
  sourceKind: 'agent_save' | 'import',
): Promise<ReadySave> {
  const tier = tierFor({
    sourceKind,
    callerKind: caller.kind,
    via: caller.via,
    untrusted: detectInstructions(text),
  });
  screenSave(text, tier); // a tier 1 save skips the rules inside screenSave
  // Before the transaction: the embedder may take seconds. Null until a check needs it.
  const vector = await embedForSave(ctx, caller.workspaceId, text);
  return { tier, verifyState: tier >= 4 ? 'waiting' : null, vector };
}

/**
 * A save's checks in its place, after the exact dedupe key: forgotten (D16), already in a file
 * (D15), then memories that say the same (D12).
 */
export async function checkSaveInPlace(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  place: SavePlace,
  ready: ReadySave,
  text: string,
): Promise<Duplicate | null> {
  const { tier, vector } = ready;
  await checkForgotten(tx, ctx, caller, place, vector, text, tier);
  try {
    await knownInFile(tx, ctx, caller, place, vector, text);
  } catch (error) {
    // A key without the read scope is told that a file says it, and not which: a name is stored too.
    const known = error instanceof DomainError && error.code === 'already_known';
    if (!known || caller.scopes.includes('read')) throw error;
    throw new DomainError('already_known', 'A file in this folder already says this');
  }
  const duplicate = await findDuplicate(tx, ctx, caller, place, vector, text);
  // A tier 6 save is never evidence (D7), whatever made it untrusted: it stays its own memory.
  return duplicate && tier === 6 ? { ...duplicate, sameId: null } : duplicate;
}

/**
 * The source of this memory's quote of `text` that an older save hashed by the place alone, so its
 * row may hold several savers' saves: it never learns a saver, and counts as someone else's.
 */
async function quotedBefore(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  kind: string,
  scope: string,
  text: string,
  memoryId: string,
): Promise<string | null> {
  const legacy = await sourceHash(tx, ctx, caller.workspaceId, scope, text);
  const [row] = await tx.execute<{ id: string }>(sql`
    select s.id from source_items s
      join memory_evidence e on e.workspace_id = s.workspace_id and e.source_item_id = s.id
     where s.workspace_id = ${caller.workspaceId} and s.kind = ${kind}
       and s.content_hash = ${legacy} and e.memory_id = ${memoryId}`);
  return row?.id ?? null;
}
