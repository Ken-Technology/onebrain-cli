import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { accessRulesActive } from '../access-rules/active.ts';
import { hasSameKeys, sameKeys, seenByAll, waitsAs } from '../access-rules/compare.ts';
import { judgeTexts, TEXTS_PER_CALL } from '../access-rules/judge.ts';
import { activeRules, keysOf } from '../access-rules/keys.ts';
import type { AccessKeys } from '../access-rules/types.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { pgErrorCode } from '../errors.ts';
import type { LoopDeps } from '../types.ts';
import type { Candidate } from './extract.ts';
import { isForgotten } from './forgotten.ts';
import { uuids } from './uuids.ts';

// Who may see what a session taught (DEV-32616): the judgement each statement gets before the merge,
// and what the merge makes of it under the rules of the moment it writes.

const CANDIDATES_COLUMN = 'extractions.candidates_enc';
/** How often one write is tried while the rules change under it. */
const WRITES = 3;
/** memories_access_insert, packages/db/sql/371-access-keys.sql. */
const REFUSED_KEYS = '42501';

/** Whom a row's source came from (null: nobody known), and whether its place is a shared folder. */
export type Origin = { person: string | null; shared: boolean };

/**
 * The workspace's rules at one moment: the active ones by id, with their versions, and the removed
 * ones, whose keys everyone holds (readable_access_keys, packages/db/sql/371-access-keys.sql).
 */
export type Rules = { active: Map<string, number>; removed: string[] };

/**
 * Who sees one memory. `keys` as memories.access_keys has them: null when nothing was asked (no
 * active rule, or a private place). `decided`: they are the answer. `unsure`: the model could not
 * tell, and only its person sees it. `waits`: nobody asked about every rule yet, so its person alone
 * sees it until the check decides (access-rules/check.ts).
 */
export type Audience = { keys: AccessKeys; state: 'decided' | 'unsure' | 'waits' };

/** The rules changed under a transaction that wrote by them: it is undone and tried again. */
export class RulesChanged extends Error {
  override name = 'RulesChanged';
}

/**
 * Runs a transaction that decides who sees what, again when the rules changed under it, up to WRITES
 * times: by its own look at its end, or by the insert's trigger, which refuses the keys of a removed
 * rule. It reads the rules anew each time.
 */
export async function whenRulesHold<T>(write: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await write();
    } catch (error) {
      const changed = error instanceof RulesChanged || pgErrorCode(error) === REFUSED_KEYS;
      if (!changed || tried === WRITES) throw error;
    }
  }
}

export async function rulesNow(tx: Tx, workspaceId: string): Promise<Rules> {
  const rows = await tx.execute<{ id: string; version: number; active: boolean }>(sql`
    select id, version, state = 'active' as active from access_rules
     where workspace_id = ${workspaceId} and state <> 'draft'`);
  return {
    active: new Map(rows.filter((row) => row.active).map((row) => [row.id, row.version])),
    removed: rows.filter((row) => !row.active).map((row) => row.id),
  };
}

/** Whether `versions` names each active rule in its wording of now, and so was asked about them all. */
const sawAll = (versions: Record<string, number>, rules: Rules): boolean =>
  [...rules.active].every(([id, version]) => versions[id] === version);

/** Whether the same rules are active at both moments, in the same wording. */
export const sameRules = (a: Rules, b: Rules): boolean =>
  a.active.size === b.active.size && sawAll(Object.fromEntries(a.active), b);

export const waitsFor = (origin: Origin): Audience => ({
  keys: keysOf({ ruleIds: [], unsure: true }, origin.person),
  state: 'waits',
});

/** Its person alone, until a person decides: the model could not tell, or a person had decided (chosen.ts). */
export const unsureFor = (origin: Origin): Audience => ({ ...waitsFor(origin), state: 'unsure' });

/**
 * Who sees a statement under today's rules. Only an answer asked about every active rule in its
 * current wording decides; otherwise it waits. A removed rule is left out of the answer, and an
 * unsure one may have been about it: ask again.
 */
export function audienceOf(access: Candidate['access'], origin: Origin, rules: Rules): Audience {
  if (!origin.shared || rules.active.size === 0) return { keys: null, state: 'decided' };
  if (!access || !sawAll(access.versions, rules)) return waitsFor(origin);
  if (!access.unsure) {
    return { keys: keysOf(access, null).filter((id) => rules.active.has(id)), state: 'decided' };
  }
  const gone = Object.keys(access.versions).length > rules.active.size;
  return gone ? waitsFor(origin) : unsureFor(origin);
}

/** The keys that still hide a stored memory: none of a removed rule, and none with no active rule. */
const hiding = (keys: AccessKeys, rules: Rules): string[] =>
  rules.active.size === 0 ? [] : (keys ?? []).filter((key) => !rules.removed.includes(key));

/** Whether a stored memory with `keys` is seen by exactly `audience`. */
export const sameAudience = (audience: Audience, keys: AccessKeys, rules: Rules): boolean =>
  sameKeys(audience.keys, hiding(keys, rules));

/**
 * Whether a statement of `audience` may go into a stored memory as one more quote: exactly the same
 * people see both, and neither waits for its check while the other does not, as the check may open
 * the waiting one with the other's quote in it (dream/steps/merge.ts).
 */
export const mayJoin = (
  audience: Audience,
  stored: { keys: AccessKeys; waits: boolean },
  rules: Rules,
): boolean =>
  sameAudience(audience, stored.keys, rules) &&
  (audience.keys === null || stored.waits === (audience.state === 'waits'));

/** Whether everyone who sees a stored memory with `keys` is in `audience`. */
export const seenByReadersOf = (audience: Audience, keys: AccessKeys, rules: Rules): boolean =>
  seenByAll(audience.keys, hiding(keys, rules));

/**
 * The groups a statement's neighbours are looked for in, each a condition on `m`: the memories it may
 * join (mayJoin), then the others. The model names one memory an answer, so among both a hidden
 * memory could take the place of one its readers see. With no active rule, and in a private place,
 * one group: all. The second condition has compare.ts's odd form so the planner expects it to keep
 * nearly every row and stays on the vector index.
 */
export function neighbourGroups(audience: Audience, rules: Rules): SQL[] {
  if (audience.keys === null) return [sql`true`];
  const keys = rules.removed.length
    ? sql`array(select k from unnest(m.access_keys) k where k <> all (${uuids(rules.removed)}))`
    : sql`m.access_keys`;
  const seen = hasSameKeys(keys, audience.keys);
  // Only a person's key says nothing of whether the memory waits.
  const waits = audience.state === 'waits';
  const same = audience.state === 'decided' ? seen : sql`(${seen} and ${waitsAs(waits)})`;
  return [same, sql`case when ${same} then 1 else 0 end <> 1`];
}

/**
 * isForgotten for a statement of `origin`'s person that `audience` will see. A forget counts when
 * they may know of it: its keys are among the audience's and the person's own, or of removed rules.
 * A forget's dedupe key is hashed with exactly its own keys, so the words are looked for under each.
 * So what one person forgot while it waited with them stays when somebody else says it: dropping that
 * would tell them of a forget they may not know of.
 */
export async function restatesForget(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  place: { folderNodeId: string | null; ownerPrincipalId: string | null },
  said: {
    text: string;
    embedded: { vector: number[]; modelId: string } | null;
    origin: Origin;
    audience: Audience;
  },
): Promise<boolean> {
  const { text, embedded, origin, audience } = said;
  if (!origin.shared) return isForgotten(tx, deps, workspaceId, place, embedded, text);
  const own = origin.person ? [origin.person] : [];
  const decided = [...(audience.keys ?? [])];
  const known = [...new Set([...own, ...decided])];
  const under = (accessKeys: string[], vector: typeof embedded) =>
    isForgotten(tx, deps, workspaceId, { ...place, accessKeys }, vector, text);
  if (await under(known, embedded)) return true;
  for (const keys of [own, decided]) {
    if (keys.length > 0 && !sameKeys(keys, known) && (await under(keys, null))) return true;
  }
  return false;
}

/**
 * Judges an extraction's stored statements against the active rules before its merge (judgeTexts,
 * TEXTS_PER_CALL a call, no transaction open). Each keeps the rules that cover it and the version of
 * every rule it was asked about (Candidate.access). No active rule or a private source: nothing is
 * asked. Never throws: with the model down or the month at its cap a statement stays undecided and is
 * merged as a memory that waits for its check. The write names the ciphertext the call was made for,
 * so a row merged, erased from or judged meanwhile is left alone. The direct extraction calls it
 * before sending the merge; a batch writes up to 500 results in a row, so there the merge job calls
 * it (`batched`), only for a row a batch answered.
 */
export async function judgeCandidates(
  deps: LoopDeps,
  job: { workspaceId: string; extractionId: string },
  options: { batched?: boolean } = {},
): Promise<void> {
  const { workspaceId, extractionId } = job;
  try {
    if (!(await withLoop(deps.db, workspaceId, (tx) => accessRulesActive(tx), { readOnly: true })))
      return;
    const read = await withLoop(deps.db, workspaceId, async (tx) => {
      const [row] = await tx.execute<{ candidates_enc: Buffer }>(sql`
        select e.candidates_enc from extractions e
          join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
          join nodes f on f.workspace_id = s.workspace_id and f.id = s.folder_node_id
         where e.workspace_id = ${workspaceId} and e.id = ${extractionId}
           and e.state = 'extracted' and e.candidates_enc is not null
           and (e.batch_id is not null or not ${options.batched === true})
           and f.visibility <> 'private' and f.deleted_at is null`);
      if (!row) return null;
      const json = await decryptField(
        tx,
        deps,
        workspaceId,
        CANDIDATES_COLUMN,
        extractionId,
        row.candidates_enc,
      );
      return {
        enc: row.candidates_enc,
        candidates: JSON.parse(json) as Candidate[],
        rules: await activeRules(tx, deps, workspaceId),
      };
    });
    if (!read || read.rules.length === 0) return;
    const { rules, candidates } = read;
    const versions = Object.fromEntries(rules.map(({ id, version }) => [id, version]));
    const open = candidates.filter((candidate) => !candidate.access);
    for (let at = 0; at < open.length; at += TEXTS_PER_CALL) {
      const some = open.slice(at, at + TEXTS_PER_CALL);
      const texts = some.map((candidate) => candidate.text);
      const verdicts = await judgeTexts(deps, workspaceId, rules, texts);
      for (const [i, candidate] of some.entries()) {
        const verdict = verdicts[i];
        if (verdict) candidate.access = { ...verdict, versions };
      }
      // After every 20: what they paid for stays, also when the next ones have to wait.
      const json = JSON.stringify(candidates);
      const kept = await withLoop(deps.db, workspaceId, async (tx) => {
        const enc = Buffer.from(
          await encryptField(tx, deps, workspaceId, CANDIDATES_COLUMN, extractionId, json),
        );
        const [row] = await tx.execute(sql`
          update extractions set candidates_enc = ${enc}
           where workspace_id = ${workspaceId} and id = ${extractionId} and state = 'extracted'
             and candidates_enc = ${read.enc}
          returning id`);
        return row ? enc : null;
      });
      if (!kept) return;
      read.enc = kept;
    }
  } catch (error) {
    log.warn('What a session taught goes on without its access check', {
      workspaceId,
      extractionId,
      name: (error as Error).name,
    });
  }
}
