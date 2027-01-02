import { randomUUID } from 'node:crypto';
import { memories, sourceItems, type Tx } from '@onebrain/db';
import { eq, sql } from 'drizzle-orm';
import { sameKeys } from '../access-rules/compare.ts';
import { decideMemoryAccess } from '../access-rules/keys.ts';
import { pendingLoopKeys } from '../access-rules/queue.ts';
import type { AccessKeys } from '../access-rules/types.ts';
import { spendTries } from '../access-rules/waiting.ts';
import { recordAudit } from '../audit/record.ts';
import { encryptField } from '../crypto/index.ts';
import { routeDetail } from '../folder-map/route.ts';
import type { Routed, StayReason } from '../folder-map/types.ts';
import { dedupeKey, memoryScope } from '../memories/keys.ts';
import { findLive, lockKey } from '../memories/store.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { LoopDeps, SourceTier } from '../types.ts';
import { type Audience, RulesChanged } from './audience.ts';
import type { Candidate } from './extract.ts';
import { loopCaller } from './guard.ts';

/**
 * One more quote for a memory, from one source. `personTurn`: the person typed the quoted line in a
 * session (typedByPerson). `sourceTier`: the tier the quote was saved with, which delete_source gives
 * the memory back once another source goes; a copy passes the row's own, null reads the source's. A
 * second quote from the same source keeps the row's quote and only gives it a stronger known tier
 * (web output at 6 that the person then types at 3 is 3). The caller records the audit event.
 */
export async function addEvidence(
  tx: Tx,
  deps: LoopDeps,
  memoryId: string,
  sourceItemId: string,
  quote: string,
  personTurn = false,
  sourceTier: number | null = null,
): Promise<void> {
  // Row-level security shows the loop role this workspace only, so the row found is this workspace's.
  const [memory] = await tx
    .select({ workspaceId: memories.workspaceId })
    .from(memories)
    .where(eq(memories.id, memoryId));
  if (!memory) throw new Error('addEvidence: no such memory in this workspace');
  const id = randomUUID();
  const quoteEnc = Buffer.from(
    await encryptField(tx, deps, memory.workspaceId, 'memory_evidence.quote_enc', id, quote),
  );
  // 1 is strongest; 7 is weaker than any tier, so a known tier replaces a null and a null replaces
  // nothing. The loop may update source_tier alone (sql/315-stier-evidence-stronger-tier.sql).
  await tx.execute(sql`
    insert into memory_evidence
      (id, workspace_id, memory_id, source_item_id, quote_enc, person_turn, source_tier)
    values (${id}, ${memory.workspaceId}, ${memoryId}, ${sourceItemId}, ${quoteEnc}, ${personTurn},
            ${sourceTier})
    on conflict (memory_id, source_item_id) do update set source_tier = excluded.source_tier
     where excluded.source_tier < coalesce(memory_evidence.source_tier, 7)`);
}

/**
 * A stronger source for a statement a memory already says lifts its tier (1 is strongest); a weaker
 * one changes nothing. A tier 6 memory stays in quarantine however often it is repeated, except by
 * `sameWords`: its own words from a source of tier 1 to 3 that detectInstructions does not flag. A
 * source of tier 1 to 3 also clears an `unsupported`, `capped` or `waiting` check and its confidence
 * on a memory it lifts to tier 1 to 3, or that is already there: the verifier never checks such a
 * memory again (verify/memory.ts isDue), so the cap would hold for good. That never raises a tier and
 * never touches tier 6. No tier reads as 4. remember, mergeDuplicate and acceptMemory lift through
 * this too. The caller records the audit event.
 */
export async function liftTier(
  tx: Tx,
  workspaceId: string,
  memoryId: string,
  tier: SourceTier,
  sameWords?: string,
): Promise<void> {
  const frees = sameWords !== undefined && tier <= 3 && !detectInstructions(sameWords);
  const clears = tier <= 3 ? sql`verify_state in ('unsupported', 'capped', 'waiting')` : sql`false`;
  await tx.execute(sql`
    update memories
       set source_tier = least(coalesce(source_tier, 4), ${tier}),
           verify_state = case when ${clears} then null else verify_state end,
           verifier_confidence = case when ${clears} then null else verifier_confidence end
     where workspace_id = ${workspaceId} and id = ${memoryId}
       and ((coalesce(source_tier, 4) > ${tier} and coalesce(source_tier, 4) < ${frees ? 7 : 6})
            or (${clears} and coalesce(source_tier, 4) <= 3))`);
}

/**
 * Takes the dedupe lock of every text about to be saved, in one order (by key), before the caller
 * writes anything; saveLoopMemory takes its own again, which costs nothing in one transaction. Every
 * audit event holds the workspace's audit lock to the end of the transaction. Without this, a job
 * holding it could wait for a text's lock that a `remember` holds while waiting for the audit lock: a
 * deadlock that may end the person's request. So the audit lock is always the last. Answers the keys,
 * in the order they were locked.
 */
export async function lockLoopMemories(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  items: {
    place: { folderNodeId: string | null; ownerPrincipalId: string | null };
    text: string;
    accessKeys?: AccessKeys;
  }[],
): Promise<string[]> {
  const keys = new Set<string>();
  for (const { place, text, accessKeys } of items) {
    const scope = memoryScope(place.folderNodeId, place.ownerPrincipalId, accessKeys);
    keys.add(await dedupeKey(tx, deps, workspaceId, scope, text));
  }
  const sorted = [...keys].sort();
  for (const key of sorted) await lockKey(tx, key);
  return sorted;
}

/**
 * Saves one candidate in `folderNodeId`, or private to `ownerPrincipalId`: where its source is, or
 * for a session in the capture folder where the router put it (`route`, merge.ts routePlace). A
 * routed save is a save, never a move: its event says how it was routed (`route` and `folderId`, no
 * content), and a new memory is noted in memory_routes.
 *
 * The dedupe key comes first, under the lock remember takes: the same statement in the same place
 * (with an active access rule, what the source's person has waiting there) gets one more evidence row
 * and no new memory, and takes a stronger source's tier (liftTier). A tier 6 repeat of a memory of
 * tier 1 to 5 changes and records nothing, so a web page that copies a trusted memory never raises
 * its corroboration. Otherwise an unreviewed memory by the one-brain agent, on behalf of a private
 * source's owner, with its kind, source and quote, waiting for its check when of tier 4 or 5.
 *
 * Runs inside the caller's withLoop transaction; the caller queues the chunk job after the commit,
 * and calls lockLoopMemories first when it saves more than one text.
 *
 * `access` is who sees it (audience.ts), written with the memory (memories_access_note,
 * packages/db/sql/371-access-keys.sql), so nobody ever sees it undecided. A memory the insert's
 * trigger gives other keys, because the rules are not those `access` came from, is undone
 * (RulesChanged).
 */
export async function saveLoopMemory(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  input: {
    text: string;
    kind: Candidate['kind'];
    folderNodeId: string | null;
    ownerPrincipalId: string | null;
    sourceItemId: string;
    quote: string;
    /** The trust tier of what this memory was learnt from; left out, the column stays null. */
    sourceTier?: SourceTier;
    /** The quote is a line the person typed in a session (addEvidence); left out, it is not. */
    personTurn?: boolean;
    supersedesId?: string;
    /** The loop.merge decision recorded for a created memory; an exact repeat is always 'same'. */
    decision?: 'new' | 'corrects' | 'different';
    /**
     * For decision 'corrects': the memory the merge named, and which of the two stays live, both in the
     * loop.merge detail. 'existing' saves this one already retired: an older statement, kept with its
     * quote, that a newer memory outlives.
     */
    pair?: { memoryId: string; kept: 'new' | 'existing' };
    /** How the folder map's router picked `folderNodeId`; left out or null, it is the source's place. */
    route?: Routed | null;
    /** Why the router left the save in its source's place, when it took the save at all. */
    stayed?: StayReason | null;
    /**
     * Who sees it, and the person its source came from. Left out, no rule was asked about: with one
     * active it waits with that person (pendingLoopKeys).
     */
    access?: Audience & { person: string | null };
  },
): Promise<{ memoryId: string; created: boolean }> {
  // Row-level security shows the loop role this workspace only, so the row found is this workspace's.
  const [source] = await tx
    .select({ workspaceId: sourceItems.workspaceId })
    .from(sourceItems)
    .where(eq(sourceItems.id, input.sourceItemId));
  if (!source) throw new Error('saveLoopMemory: no such source in this workspace');
  const { workspaceId } = source;
  // The person a private source belongs to: its owner, or the owner of the private folder it is in.
  let onBehalfOf = input.ownerPrincipalId;
  if (input.folderNodeId) {
    const [folder] = await tx.execute<{ owner: string | null }>(sql`
      select owner_principal_id as owner from nodes
      where workspace_id = ${workspaceId} and id = ${input.folderNodeId} and visibility = 'private'`);
    onBehalfOf = folder?.owner ?? null;
  }
  const caller = loopCaller(workspaceId, agentId, onBehalfOf);
  const how = routeDetail(input.route, input.stayed, input.folderNodeId);
  const accessKeys = input.access
    ? input.access.keys
    : await pendingLoopKeys(tx, workspaceId, input.folderNodeId, input.sourceItemId);
  const scope = memoryScope(input.folderNodeId, input.ownerPrincipalId, accessKeys);
  const key = await dedupeKey(tx, deps, workspaceId, scope, input.text);
  await lockKey(tx, key);
  const existing = await findLive(tx, caller, key);
  if (existing) {
    if (input.sourceTier === 6) {
      const [row] = await tx.execute<{ tier: number }>(sql`
        select coalesce(source_tier, 4)::int as tier from memories
         where workspace_id = ${workspaceId} and id = ${existing}`);
      if (row && row.tier < 6) return { memoryId: existing, created: false };
    }
    await addEvidence(
      tx,
      deps,
      existing,
      input.sourceItemId,
      input.quote,
      input.personTurn,
      input.sourceTier,
    );
    if (input.sourceTier !== undefined) {
      await liftTier(tx, workspaceId, existing, input.sourceTier, input.text);
    }
    await recordAudit(tx, caller, {
      action: 'loop.merge',
      resourceKind: 'memory',
      resourceId: existing,
      detail: { decision: 'same', sourceId: input.sourceItemId, ...how },
    });
    return { memoryId: existing, created: false };
  }
  // The older statement of a corrects pair is born retired: never live, so never chunked or targeted.
  const retired = input.pair?.kept === 'existing';
  const newId = randomUUID();
  const [row] = await tx
    .insert(memories)
    .values({
      id: newId,
      workspaceId,
      folderNodeId: input.folderNodeId,
      ownerPrincipalId: input.ownerPrincipalId,
      textEnc: await encryptField(tx, deps, workspaceId, 'memories.text_enc', newId, input.text),
      status: retired ? 'retired' : 'unreviewed',
      kind: input.kind,
      validFrom: deps.now(),
      validTo: retired ? deps.now() : null,
      supersedesId: input.supersedesId ?? null,
      sourceItemId: input.sourceItemId,
      sourceTier: input.sourceTier ?? null,
      // As remember does for a save of tier 4 and up: an agent's or the CLI's upload, or a session
      // an agent key posted, is drafted from only once the verifier checked it (S-tier F4, D8).
      // queueChecks queues the check once someone was shown it. Tier 6 is never drafted from (DRAFTABLE).
      verifyState: input.sourceTier === 4 || input.sourceTier === 5 ? 'waiting' : null,
      authorPrincipalId: agentId,
      onBehalfOf,
      dedupeKey: key,
      accessKeys: accessKeys && [...accessKeys],
    })
    .returning({ id: memories.id, accessKeys: memories.accessKeys });
  const { id: memoryId, accessKeys: given } = row as { id: string; accessKeys: AccessKeys };
  if (input.access && !sameKeys(accessKeys, given)) throw new RulesChanged();
  if (input.access?.state === 'unsure') {
    // It was asked about, so the tick leaves it alone until a rule changes (access-rules/check.ts).
    const verdict = { ruleIds: [], unsure: true };
    const personId = input.access.person;
    await decideMemoryAccess(tx, { memoryId, verdict, personId, dedupeKey: key });
    await spendTries(tx, workspaceId, memoryId);
  }
  await addEvidence(
    tx,
    deps,
    memoryId,
    input.sourceItemId,
    input.quote,
    input.personTurn,
    input.sourceTier,
  );
  // Where the router took it: a pick, or its source's folder and why it stayed there.
  const routed = input.route
    ? { folderId: input.route.folderId, route: input.route.route, why: null }
    : input.stayed && input.folderNodeId
      ? { folderId: input.folderNodeId, route: 'stayed', why: input.stayed }
      : null;
  if (routed) {
    await tx.execute(sql`
      insert into memory_routes (memory_id, workspace_id, folder_node_id, route, why)
      values (${memoryId}, ${workspaceId}, ${routed.folderId}, ${routed.route}, ${routed.why})`);
  }
  await recordAudit(tx, caller, {
    action: 'loop.merge',
    resourceKind: 'memory',
    resourceId: memoryId,
    detail: {
      decision: input.decision ?? 'new',
      sourceId: input.sourceItemId,
      ...input.pair,
      ...how,
    },
  });
  return { memoryId, created: true };
}
