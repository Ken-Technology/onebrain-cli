import { type DraftJob, loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopDeps } from '../../types.ts';
import { clusterMemories, untargetedMemories } from '../cluster.ts';
import type { LoopState } from '../guard.ts';
import { SKILL_KINDS } from '../prompts/new-skill.ts';
import { SKILL_HOME } from '../propose/new-skill.ts';
import { thresholds } from '../thresholds.ts';

const MAX_MEMORIES = 60; // the loop-propose payload's limit
const uuids = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`; // one parameter, however long the list

/**
 * Queues a draft for each shared folder where enough procedure and correction memories from
 * enough different sessions sit close together and bear on no file or skill (they are untargeted,
 * so no skill was above the floor). An upload is not a session: the kinds of the sources are
 * looked up, never their content. Memories count when made or checked since the loop's first
 * switch-on (SINCE_FIRST_ON), so a later off and on drops none, and older ones the first pass sent
 * in a draft count once its hold is over (regroup_at). One group a folder a tick, the largest that
 * passes. It calls no model; prepareNewSkill checks the place again before any call. Returns the
 * jobs sent.
 */
export async function queueNewSkills(deps: LoopDeps, state: LoopState): Promise<number> {
  const t = thresholds(deps.env);
  // memories_targeted_skills_idx (302-loop-reads.sql) holds exactly these kinds: a change to
  // SKILL_KINDS states that index again under a new name, or this read walks every memory.
  const memories = await withLoop(deps.db, state.workspaceId, (tx) =>
    untargetedMemories(tx, deps, { firstEnabledAt: state.firstEnabledAt, kinds: [...SKILL_KINDS] }),
  );
  // Largest first, and a private group has no folder.
  const clusters = clusterMemories(memories, t.clusterFloor).filter(
    (cluster) => cluster[0]?.folderNodeId && cluster.length >= t.newSkillMin,
  );
  if (clusters.length === 0) return 0;
  const folderIds = [...new Set(clusters.map((cluster) => cluster[0]?.folderNodeId as string))];
  const sourceIds = [...new Set(clusters.flat().flatMap((memory) => memory.sourceItemIds))];
  const found = await withLoop(deps.db, state.workspaceId, async (tx) => ({
    homes: await tx.execute<{ id: string }>(
      sql`select f.id from nodes f where f.id = any(${uuids(folderIds)}) and ${SKILL_HOME}`,
    ),
    sessions: await tx.execute<{ id: string }>(
      sql`select s.id from source_items s where s.id = any(${uuids(sourceIds)}) and s.kind = 'session'`,
    ),
  }));
  const homes = new Set(found.homes.map((row) => row.id));
  const sessions = new Set(found.sessions.map((row) => row.id));
  const jobs = new Map<string, DraftJob>();
  for (const cluster of clusters) {
    const folderId = cluster[0]?.folderNodeId as string;
    if (!homes.has(folderId) || jobs.has(folderId)) continue;
    const group = cluster
      .filter((memory) => memory.sourceItemIds.some((id) => sessions.has(id)))
      .slice(0, MAX_MEMORIES);
    const seen = new Set(
      group.flatMap((memory) => memory.sourceItemIds).filter((id) => sessions.has(id)),
    );
    if (group.length < t.newSkillMin || seen.size < t.newSkillSessions) continue;
    jobs.set(folderId, {
      workspaceId: state.workspaceId,
      kind: 'new-skill',
      nodeId: folderId,
      privateTo: null,
      memoryIds: group.map((memory) => memory.id),
    });
  }
  // A send that throws ends this step: tick.ts catches and logs it, as for every step.
  let queued = 0;
  for (const job of jobs.values()) {
    const sent = await sendJob(deps.queue, QUEUES.loopPropose, job, {
      singletonKey: loopProposeKey(job),
    });
    if (sent) queued += 1;
  }
  return queued;
}
