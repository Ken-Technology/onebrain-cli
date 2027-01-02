import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { AccessKeys } from '../access-rules/index.ts';
import { hashField, hashFields } from '../crypto/index.ts';
import type { Ctx, SavePlace } from '../types.ts';

type Keys = Pick<Ctx, 'keys'>;

/**
 * Where a memory lives, as one string: its folder, or its private owner. Task 15 uses the same form.
 * With access keys, also who may see it there: the same words saved for two audiences are two
 * memories, so a save never merges into a row its saver may not see. Sorted, as the keys are a set.
 * Without any the string stays what it always was, so every stored dedupe key still matches.
 */
export const memoryScope = (
  folderNodeId: string | null,
  ownerPrincipalId: string | null,
  accessKeys?: AccessKeys,
) => {
  const place = folderNodeId ? `folder:${folderNodeId}` : `private:${ownerPrincipalId}`;
  return accessKeys?.length ? `${place} keys ${[...accessKeys].sort().join(',')}` : place;
};

/** Case and runs of white space do not make a new memory. */
const hashed = (scope: string, text: string) =>
  `${scope}\n${text.toLowerCase().replace(/\s+/g, ' ').trim()}`;

export const dedupeKey = (tx: Tx, ctx: Keys, workspaceId: string, scope: string, text: string) =>
  hashField(tx, ctx, workspaceId, hashed(scope, text));

/** dedupeKey of many memories, with the workspace's key read once. */
export const dedupeKeysOf = (
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  items: { scope: string; text: string }[],
) =>
  hashFields(
    tx,
    ctx,
    workspaceId,
    items.map(({ scope, text }) => hashed(scope, text)),
  );

type Place = Pick<SavePlace, 'folderNodeId' | 'ownerPrincipalId'>;

/**
 * The sets of access keys a memory the caller can see may have in this place: none, the caller's own
 * (one that waits for its check), and one or two of the rules they hold, removed ones too. A dedupe
 * key is hashed with its memory's keys, so a text is looked up under each. Two removed rules are not
 * tried together: everyone holds every removed rule for good, and with 200 of them those pairs made
 * a save take two seconds. Nor are three rules. A repeat of a memory with such keys is saved on its
 * own, and its check joins the two.
 */
export async function readableKeySets(tx: Tx, caller: Caller, place: Place): Promise<AccessKeys[]> {
  if (!place.folderNodeId) return [null];
  const [row] = await tx.execute<{ held: string[]; removed: string[] }>(
    sql`select readable_access_keys() as held, removed_access_rules() as removed`,
  );
  const removed = row?.removed ?? [];
  const gone = new Set(removed);
  const active = (row?.held ?? []).filter((key) => key !== caller.actsAs && !gone.has(key));
  const pairs = active.flatMap((one, i) =>
    [...active.slice(i + 1), ...removed].map((other) => [one, other]),
  );
  return [null, [caller.actsAs], ...[...active, ...removed].map((rule) => [rule]), ...pairs];
}

/** The dedupe key of `text` in this place under each of `sets` (readableKeySets). */
export const dedupeKeys = (
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  place: Place,
  sets: AccessKeys[],
  text: string,
) =>
  hashFields(
    tx,
    ctx,
    workspaceId,
    sets.map((keys) => hashed(memoryScope(place.folderNodeId, place.ownerPrincipalId, keys), text)),
  );

/**
 * The place a save's source row is hashed under: the memory's place and whom the save was for,
 * the caller's actsAs (memories/store.ts, insertSource). So a row remember or forget writes holds
 * one saver's saves only, a person's and their own agents' together, and two savers of the same
 * words in the same place never share one. Rows stored before DEV-20542 hashed the place alone
 * (`scope`), and a lifted repeat's `scope by <the saver's principal id>`: for a person's agent,
 * the agent's own id.
 */
export const savedBy = (scope: string, saver: string) => `${scope} by ${saver}`;

export const sourceHash = (
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  scope: string,
  content: string,
) => hashField(tx, ctx, workspaceId, `${scope}\n${content}`);
