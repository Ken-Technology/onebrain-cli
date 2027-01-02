import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createQueue, loadEnv, log, requireSetting } from '@onebrain/core';
import { type Caller, closeDb, createDb, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { explainAccessFor } from './access/explain.ts';
import { createAgent, listAgents } from './agents/agents.ts';
import { createKey, listKeys, revokeKey } from './agents/keys.ts';
import { openKeyStore } from './crypto/open-key-store.ts';
import { DomainError } from './errors.ts';
import { listGrants, putGrant } from './grants/grants.ts';
import { requireAdmin } from './identity/roles.ts';
import { callerOfPerson } from './identity/sign-in.ts';
import { lockForLoop, unlockForLoop } from './loop/lock.ts';
import { deleteNode } from './tree/delete.ts';
import { createFolder } from './tree/folders.ts';
import { findNode } from './tree/nodes.ts';
import type { AgentKey, Ctx } from './types.ts';

/** The name the orchestration part saves under, and its two folders, each with a key of its own. */
const AGENT = 'pulse';
const PARTS = ['linear', 'pages'] as const;
type Part = (typeof PARTS)[number];
type Who = { principalId: string; workspace: string };

/**
 * `took`: the folders that were in the memory already and that this run took as the part's own with
 * nothing but their look to say so: empty, and as the script makes them. Left out when there is none,
 * so the answer is then the one that every earlier release gave.
 */
export type OrchestrationKeys = (
  | { made: false }
  | { made: true; workspace: string; keys: Record<Part, string> }
) & { took?: Part[] };

/**
 * The person this was asked as is no admin of the team: made an editor since, or taken off it. The
 * script then ends with NO_ADMIN, and `onebrain server up` asks who the team's admin is now.
 */
export class NoAdminAnyMore extends DomainError {
  constructor() {
    super('forbidden', 'The person this was asked as is no admin of the team any more.');
  }
}
/** How a script ends then, this one and loop-setup.ts. Any other failure ends with 1. */
export const NO_ADMIN = 3;

/** Before anything is made: an editor may make a folder, and nothing else of this. */
export async function adminOf(ctx: Ctx, who: Who): Promise<Caller> {
  try {
    const caller = (await callerOfPerson(ctx, who.principalId, who.workspace, 'cli')) as Caller;
    requireAdmin(caller);
    return caller;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    throw new NoAdminAnyMore();
  }
}

/**
 * The longest-standing admin, for a server whose first admin is none any more. Runs as onebrain_owner, so it
 * gives whoever may run it nothing new.
 */
export async function standingAdmin(options: {
  databaseUrl: string;
  workspace: string;
}): Promise<{ admin: string; email: string }> {
  const db = createDb(options.databaseUrl, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);
      const [first] = await tx.execute<{ admin: string; email: string }>(sql`
        select p.id as admin, p.email
          from workspaces w
          join workspace_members m on m.workspace_id = w.id and m.role = 'admin'
          join principals p on p.id = m.principal_id
         where w.slug = ${options.workspace} and w.delete_requested_at is null
           and p.kind = 'user' and p.deleted_at is null and p.email is not null
         order by m.created_at, m.id
         limit 1`);
      if (!first) {
        throw new DomainError(
          'not_found',
          'This team has no admin, and only an admin gives the orchestration part its place in the memory or takes it back: nothing was changed.',
        );
      }
      return { admin: first.admin, email: first.email };
    });
  } finally {
    await closeDb(db);
  }
}

/** The agent of that name. A team has one at most: the team's own, or a person's. */
const findNamed = async (ctx: Ctx, caller: Caller) =>
  (await listAgents(ctx, caller)).data.find((one) => one.name === AGENT && !one.deleted);
const findAgent = async (ctx: Ctx, caller: Caller) => {
  const named = await findNamed(ctx, caller);
  return named?.ownerKind === 'workspace' ? named : undefined;
};

/** The agent's keys that work: not ended, and not run out. A paused one is among them. */
const liveKeys = async (ctx: Ctx, caller: Caller, agentId: string) =>
  (await listKeys(ctx, caller, { agentId })).data.filter(
    (key) => !key.revokedAt && !(key.expiresAt && Date.parse(key.expiresAt) <= Date.now()),
  );

/**
 * The ones of them that are as this script makes them: for one of the folders, and to write alone.
 * Any other key of the agent is one that a person made, and stays theirs. A paused key is among
 * them: an admin looks at a pause, and a new key would walk around it.
 */
const isOwn = (key: AgentKey) =>
  key.scopes.join() === 'write' && PARTS.some((part) => part === key.pathPrefix);
const ownKeys = async (ctx: Ctx, caller: Caller, agentId: string) =>
  (await liveKeys(ctx, caller, agentId)).filter(isOwn);

/** The most that deleted_nodes answers in one call (packages/db/sql/107-deleted-count.sql). */
const DELETED_PAGE = 201;

/** The agent's own grant on that folder: one that is set there, and not on a folder above it. */
const ownGrant = async (ctx: Ctx, caller: Caller, path: Part, agentId: string) =>
  (await listGrants(ctx, caller, { path })).data.find(
    (one) => one.grantee.id === agentId && !one.inheritedFrom,
  );

/**
 * What has that name is the team's: nothing of it is changed, and nothing else is made. A folder may
 * still be the part's own, from a setup whose agent an admin deleted since: its grants went with it.
 * Only a person knows, so the sentence names that way on too. `gone`: there is no such agent now.
 */
const taken = (path: Part, kind = 'folder', gone = false) => {
  const first = gone ? 'onebrain admin agents create pulse --workspace-agent, then ' : '';
  const own =
    kind === 'folder'
      ? `, or, when it is the part's own from an earlier setup, give the team's agent pulse the role edit on it (${first}onebrain admin grants put ${path} --principal pulse --role edit)`
      : '';
  return new DomainError(
    'conflict',
    `The memory already has a ${kind} named ${path} that is not known as the orchestration part's, and the part would write over what the team keeps there, so nothing was changed: rename it or move it into another folder${own}, then run this again.`,
  );
};

/**
 * A person's own agent has the name, and a team has one agent of a name: the part's cannot be made.
 * One Brain renames no agent, so theirs is deleted and made again. Whose it is, every member sees.
 */
const theirs = (owner: string | undefined) =>
  new DomainError(
    'conflict',
    `The orchestration part saves as the team's agent ${AGENT}, and ${owner ?? 'a person of the team'} has an agent of their own with that name, so nothing was changed. Their agent needs another name, and One Brain renames none: delete it (onebrain admin agents delete ${AGENT}, which ends its keys) and make it again under another name, then run this again.`,
  );

/**
 * What there is of the agent and one folder, in one statement, so all of it holds at one moment.
 * - `bare`: nothing in the folder and nothing set on it. In it: a file or folder below, also a restorable
 *   deleted one (deleted_nodes), a memory that is not rejected (a forgotten or archived one comes back), a
 *   session or upload (a save's own row, left when its memory is forgotten, is none), a waiting new-file
 *   proposal. On it: a grant, a place in the folder map, tags, a description, reviewers. The loop's lock is no
 *   sign of anybody.
 * - `blind`: an access rule is or was switched on, so the folder may hold memories this admin is not shown (a
 *   memory waiting for its check keeps its person's key after the rule is removed). A rule that never left
 *   draft hid nothing.
 * - `locked`: the loop's lock set on the folder itself.
 */
async function look(tx: Tx, caller: Caller, path: Part, nodeId: string | null, agentId?: string) {
  const [ws, node] = [caller.workspaceId, sql`${nodeId}::uuid`];
  // What was deleted at or below the path, newest first, a page of it. An older folder of the same
  // name is among them and is nothing of this one's. A page of nothing else hides what comes after
  // it: the folder then counts as one that holds something.
  const deleted = sql`(select d.path, count(*) over () as found
                         from deleted_nodes(${path}::text, null, null, ${DELETED_PAGE}) d) d
                      where d.path <> ${path} or d.found >= ${DELETED_PAGE}`;
  const has = (rows: SQL) => sql`exists (select 1 from ${rows})`;
  const [seen] = await tx.execute<{
    agent: boolean;
    bare: boolean;
    blind: boolean;
    locked: boolean;
    role: string | null;
  }>(sql`
    select ${has(sql`principals where id = ${agentId ?? null}::uuid and deleted_at is null`)} as agent,
           not (${has(sql`nodes where workspace_id = ${ws} and parent_id = ${node} and deleted_at is null`)}
             or ${has(deleted)}
             or ${has(sql`memories where workspace_id = ${ws} and folder_node_id = ${node}
                           and status <> 'rejected'`)}
             or ${has(sql`source_items where workspace_id = ${ws} and folder_node_id = ${node}
                           and kind not in ('agent_save', 'import')`)}
             or ${has(sql`improvements where workspace_id = ${ws} and node_id = ${node}
                           and status in ('pending', 'deferred')`)}
             or ${has(sql`grants where workspace_id = ${ws} and node_id = ${node}`)}
             or ${has(sql`folder_map_entries where workspace_id = ${ws} and folder_node_id = ${node}`)}
             or ${has(sql`folder_maps where workspace_id = ${ws} and landing_node_id = ${node}`)}
             or ${has(sql`node_meta where workspace_id = ${ws} and node_id = ${node}`)}
             or ${has(sql`folder_reviewers where workspace_id = ${ws} and node_id = ${node}`)}) as bare,
           ${has(sql`access_rules where workspace_id = ${ws}
                       and (state = 'active' or activated_at is not null)`)} as blind,
           ${has(sql`loop_locks where workspace_id = ${ws} and node_id = ${node}`)} as locked,
           (select role from grants
             where workspace_id = ${ws} and node_id = ${node}
               and grantee_kind = 'principal' and grantee_id = ${agentId ?? null}::uuid) as role`);
  return {
    agent: seen?.agent === true,
    bare: seen?.bare === true,
    blind: seen?.blind !== false,
    locked: seen?.locked === true,
    role: seen?.role,
  };
}

/**
 * A folder is the part's when its agent has a writing grant on it, or when it is bare, the agent is there and
 * the admin sees all the team keeps (look): a run cut off between folder and grant. An admin may have made
 * such a folder by hand, so `took` names those. A grant to look alone makes none the part's. Any other folder
 * is the team's and stops the run before the first write. `lockless`: own folders that never had the loop's
 * lock (a grant given by hand), so the lock is still owed; one an admin lifted is not.
 */
async function foldersThere(ctx: Ctx, caller: Caller, agentId: string | undefined) {
  const there = new Set<Part>();
  const lockless = new Set<Part>();
  const took: Part[] = [];
  for (const path of PARTS) {
    const { node, never, ...seen } = await withPrincipal(ctx.db, caller, async (tx) => {
      const node = await findNode(tx, caller, path);
      const seen = await look(tx, caller, path, node?.id ?? null, agentId);
      const asked = !!node && !seen.locked && (seen.role === 'edit' || seen.role === 'manage');
      return { node, ...seen, never: asked && !(await hadLock(tx, caller, node.id)) };
    });
    if (agentId && !seen.agent) {
      throw new DomainError(
        'conflict',
        `The team's agent ${AGENT} was deleted while this looked at the memory, so nothing was changed: run this again.`,
      );
    }
    if (!node) continue;
    const isFolder = node.kind === 'folder';
    const own = isFolder && (seen.role === 'edit' || seen.role === 'manage');
    const cutOff =
      isFolder &&
      seen.agent &&
      seen.bare &&
      !seen.blind &&
      node.access === 'open' &&
      node.writePolicy === 'direct';
    if (!own && !cutOff) throw taken(path, node.kind, !agentId);
    there.add(path);
    if (!own) took.push(path);
    if (own && never) lockless.add(path);
  }
  return { there, took, lockless };
}

/**
 * Whether the folder ever had the loop's lock. The lock route records each call (loop.lock,
 * loop/lock.ts), and an event stays for good.
 */
const hadLock = async (tx: Tx, caller: Caller, nodeId: string) =>
  (
    await tx.execute(sql`
      select 1 from audit_events
       where workspace_id = ${caller.workspaceId} and action = 'loop.lock'
         and resource_id = ${nodeId}::uuid
       limit 1`)
  ).length > 0;

/**
 * Whether this run's own call of the lock route set the lock, or found one: its event says so
 * (`changed`), and carries the id that every event of this run has. Undefined when it is not there.
 */
const setLock = (ctx: Ctx, caller: Caller, nodeId: string) =>
  withPrincipal(ctx.db, caller, async (tx) => {
    const [event] = await tx.execute<{ changed: boolean | null }>(sql`
      select (detail->>'changed')::boolean as changed from audit_events
       where workspace_id = ${caller.workspaceId} and action = 'loop.lock'
         and resource_id = ${nodeId}::uuid and request_id = ${caller.requestId}
       order by seq desc
       limit 1`);
    return event?.changed ?? undefined;
  });

/**
 * A folder that would refuse the saves is left unchanged. A raised grant stays. The loop's lock is set only
 * the first time the agent gets the folder: an admin who lifted it meant to. `did.lock` says whose the lock
 * is from the moment it is asked for, and `granted` is told once the grant is given.
 */
async function letItWrite(
  ctx: Ctx,
  caller: Caller,
  path: Part,
  agentId: string,
  did: Did,
  lockless: boolean,
  granted?: () => void,
): Promise<void> {
  const stands = () => explainAccessFor(ctx, caller, { who: AGENT, path, action: 'write' });
  const refused = new DomainError(
    'forbidden',
    `One Brain would refuse what the orchestration part saves in ${path}/. When only people may change that folder, let agents too: onebrain admin folders update ${path} --write-policy direct`,
  );
  let { level, writePolicy } = await stands();
  if (writePolicy !== 'direct') throw refused;
  const own = await ownGrant(ctx, caller, path, agentId);
  if (!own || lockless) {
    // An admin may have set a lock since the look: the call's own event says whether this one did.
    did.lock = 'unknown';
    const { nodeId } = await lockForLoop(ctx, caller, { path });
    const set = await setLock(ctx, caller, nodeId);
    did.lock = set === undefined ? 'unknown' : set ? 'own' : undefined;
  }
  // Only in a folder that this run made, or that a run which was cut off left: any other that was
  // there has the grant, or the run has stopped.
  if (!own) {
    await putGrant(ctx, caller, { path, principal: AGENT, role: 'edit' });
    granted?.();
    ({ level, writePolicy } = await stands());
  }
  if ((level !== 'edit' && level !== 'manage') || writePolicy !== 'direct') throw refused;
}

/**
 * What a run did to one folder: it made it, and whose the loop's lock is that it asked for. `own`:
 * this run set it. `unknown`: the run cannot tell. Left out: no lock was asked for, or one was there.
 */
type Did = { made?: boolean; lock?: 'own' | 'unknown' | undefined };

/** The same transaction as the database of a route's function, which then runs inside it. */
const inside = (ctx: Ctx, tx: Tx): Ctx => ({
  ...ctx,
  db: Object.assign(tx, { $client: ctx.db.$client }) as unknown as Ctx['db'],
});

/**
 * Takes back what this run did to a folder with no grant of the agent (deleted in between), which every later
 * run would stop at: lifts the lock this run set and deletes the folder it made while bare. The look and
 * delete are one transaction holding the folder's row, so whoever puts something in does so before the look,
 * or is refused after. A lock an admin may have set is never lifted. Answers sentences for what was left.
 */
async function takeBack(ctx: Ctx, caller: Caller, path: Part, agentId: string, did: Did) {
  if (!did.made && !did.lock) return;
  const unsure = `This run could not tell whether it set the lock that keeps the learning loop out of ${path}, so a lock there was left: onebrain admin loop unlock ${path}`;
  try {
    if (await ownGrant(ctx, caller, path, agentId)) return;
    if (did.lock === 'own') await unlockForLoop(ctx, caller, { path });
    const left = await withPrincipal(ctx.db, caller, async (tx) => {
      const node = await findNode(tx, caller, path);
      if (!node) return [];
      if (did.made) {
        await tx.execute(sql`
          select 1 from nodes where workspace_id = ${caller.workspaceId} and id = ${node.id}
             for update`);
      }
      const seen = await look(tx, caller, path, node.id);
      if (did.made && seen.bare) {
        await deleteNode(inside(ctx, tx), caller, { path });
        return [];
      }
      return [
        ...(did.made
          ? [
              `The folder ${path} that this run made is not empty any more, so it was left as it is.`,
            ]
          : []),
        ...(did.lock === 'unknown' && seen.locked ? [unsure] : []),
      ];
    });
    return left.join('\n') || undefined;
  } catch {
    if (did.made) {
      return `The folder ${path} that this run made could not be taken back: delete it or give it another name, then run this again.`;
    }
    return did.lock === 'own'
      ? `The lock that this run set on ${path} to keep the learning loop out could not be lifted: onebrain admin loop unlock ${path}`
      : unsure;
  }
}

/**
 * For `onebrain server up`: the orchestration part's folders, agent and a write-only key per folder, made as
 * that admin through the routes' functions, so every rule and audit event holds. When the keys in `have`
 * still work, the script's other keys end and none is made; else new ones are made and older ones last until
 * the next call. `hear` is told of each folder in `took` once it has its grant, as a run that fails later has
 * no answer. A failed run leaves nothing the next cannot mend (takeBack).
 */
export async function setupOrchestration(
  ctx: Ctx,
  who: Who,
  have: string[],
  hear?: (took: Part) => void,
): Promise<OrchestrationKeys> {
  const caller = await adminOf(ctx, who);
  // The name first. A person's own agent of that name stops it here, whatever folders there are:
  // what becomes of theirs is for them to decide.
  const before = await findNamed(ctx, caller);
  if (before && before.ownerKind !== 'workspace') throw theirs(before.owner?.email || undefined);
  const { there, took, lockless } = await foldersThere(ctx, caller, before?.id);
  const { id: agentId } = before ?? (await createAgent(ctx, caller, { name: AGENT }));
  const did = new Map<Part, Did>();
  try {
    for (const path of PARTS) {
      const mine: Did = {};
      did.set(path, mine);
      if (!there.has(path)) {
        try {
          await createFolder(ctx, caller, { path, access: 'open', writePolicy: 'direct' });
        } catch (error) {
          // Made in between, or one that this admin does not see: the team's too.
          const held =
            error instanceof DomainError && ['conflict', 'not_found'].includes(error.code);
          throw held ? taken(path) : error;
        }
        mine.made = true;
      }
      await letItWrite(
        ctx,
        caller,
        path,
        agentId,
        mine,
        lockless.has(path),
        took.includes(path) ? () => hear?.(path) : undefined,
      );
    }
  } catch (error) {
    for (const [path, mine] of did) {
      const left = await takeBack(ctx, caller, path, agentId, mine);
      if (left && error instanceof Error) error.message = `${error.message}\n${left}`;
    }
    throw error;
  }

  const said = took.length ? { took } : {};
  const live = await ownKeys(ctx, caller, agentId);
  const fits = (key: AgentKey, part: Part) => have.includes(key.keyId) && key.pathPrefix === part;
  if (PARTS.every((part) => live.some((key) => fits(key, part)))) {
    for (const { keyId } of live) {
      if (!have.includes(keyId)) await revokeKey(ctx, caller, { agentId, keyId });
    }
    return { made: false, ...said };
  }
  const keys = {} as Record<Part, string>;
  for (const pathPrefix of PARTS) {
    const { key } = await createKey(ctx, caller, { agentId, scopes: ['write'], pathPrefix });
    keys[pathPrefix] = key;
  }
  return { made: true, workspace: who.workspace, keys, ...said };
}

/**
 * Ends every key that this script made. The agent, its folders and what is in them stay. `left`: how
 * many keys of the agent still work, which a person made and only a person ends.
 */
export async function endOrchestration(ctx: Ctx, who: Who): Promise<{ left: number }> {
  const caller = await adminOf(ctx, who);
  const agent = await findAgent(ctx, caller);
  if (!agent) return { left: 0 };
  const live = await liveKeys(ctx, caller, agent.id);
  for (const { keyId } of live.filter(isOwn)) {
    await revokeKey(ctx, caller, { agentId: agent.id, keyId });
  }
  return { left: live.filter((key) => !isOwn(key)).length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      principal: { type: 'string' },
      have: { type: 'string' },
      off: { type: 'boolean' },
      admin: { type: 'boolean' },
    },
  });
  const { workspace, principal, have = '', off, admin } = values;
  if (!workspace || (!principal && !admin)) {
    console.error(
      'Usage: node packages/domain/src/orchestration-setup.ts --workspace <slug> (--principal <admin id> [--have <key id>,<key id> | --off] | --admin)',
    );
    process.exit(2);
  }
  const env = loadEnv();
  if (admin) {
    // Asked of the migrate service, which has the admin connection: the API's own sees no team that
    // the person it acts for is not on.
    try {
      const databaseUrl = requireSetting(env, 'DATABASE_URL');
      console.log(JSON.stringify(await standingAdmin({ databaseUrl, workspace })));
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    }
  } else {
    const url = requireSetting(env, 'DATABASE_APP_URL');
    const db = createDb(url, { max: 1 });
    const queue = createQueue(url);
    queue.on('error', (error) => log.error('Queue error', { name: error.name }));
    await queue.start();
    let answer: OrchestrationKeys | { made: false; left: number } | null = null;
    try {
      const ctx = { db, env, queue, keys: await openKeyStore(env) } as unknown as Ctx;
      const who = { principalId: principal as string, workspace };
      // On standard error, which the CLI shows of a run that fails: one that ends well says it in
      // its answer, and the CLI in the same words.
      const hear = (took: string) =>
        console.error(
          `The empty folder ${took} was in the memory already. It is the orchestration part's from now on.`,
        );
      answer = off
        ? { made: false, ...(await endOrchestration(ctx, who)) }
        : await setupOrchestration(ctx, who, have.split(','), hear);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      console.error(error.message);
      process.exitCode = error instanceof NoAdminAnyMore ? NO_ADMIN : 1;
    } finally {
      await queue.stop({ graceful: true });
      await closeDb(db);
    }
    // Its last word, and the last line of its standard output: the CLI reads the keys there and shows
    // them to nobody. A run that fails before this line has printed none.
    if (answer) console.log(JSON.stringify(answer));
  }
}
