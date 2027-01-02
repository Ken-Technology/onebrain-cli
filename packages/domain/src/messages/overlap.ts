import { randomUUID } from 'node:crypto';
import { type Caller, literal, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { encryptField, hashFields } from '../crypto/index.ts';
import type { Ctx } from '../types.ts';
import { TEXT_COLUMN } from './send.ts';
import { hasEnded, ownSession, relationOf, TASK_COLUMN } from './sessions.ts';
import { requireMessages } from './settings.ts';
import { countMessage, placeMessage, writeWords } from './talks.ts';
import { overlapText } from './words.ts';

/** A session that changed a file. */
type Changer = {
  /** The keyed hash of the file. */
  hash: string;
  id: string;
  address: string;
  parentId: string | null;
  personId: string;
  /** Whose access it reads with: its person, or a team agent itself (agent_session_reader). */
  readerId: string | null;
  jobId: string;
  who: string | null;
  /** How long ago it changed the file, in seconds. */
  ago: number;
  /** The branch of the folder it changed the file in, which need not be the one of its session. */
  branch: string | null;
  taskEnc: Buffer | null;
  /** Only agents of its own person may know of it: it is private, or its key opens one folder. */
  hidden: boolean;
  /** Whether an access rule is in force. */
  ruled: boolean;
  /** It is one of the own agents of the reporting session's person (agent_own). */
  own: boolean;
  /** It is the session of a fixed address. */
  fixed: boolean;
};

/** The most agents a notice names: with about 65 it was longer than a hook may show (show.ts of the CLI). */
const NAMED = 10;

/**
 * The most live agents that changed a file, the reporter included, for which the change is told. More means a
 * file every branch writes (a schema, a route list), where nobody can settle anything: in an 11 hour sample
 * 92% of shared files had at most 5. Higher limits cost many more notices per file kept.
 */
export const FEW = 5;

/**
 * POST agent-files: notes that a session changed a file, by a keyed hash of repository and path, and answers
 * how many. Each other working agent that changed it gets one notice about this one, and this one about all
 * new to it. A pair is told once per file, with an event only then. A file more than FEW live agents changed
 * is noted and told to nobody.
 *
 * `also` names the other files of the same command. One command makes one notice per agent concerned, naming
 * a few files and how many more, or `sed -i` over 1,000 files would make 1,000. Work grows with files plus
 * rows, not their product, so a large report does not hold the event loop.
 */
export async function touchFile(
  ctx: Ctx,
  caller: Caller,
  input: {
    session: string;
    repo: string;
    owner?: string;
    path: string;
    also?: string[];
    branch?: string;
  },
): Promise<number> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const { workspaceId } = caller;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const { id } = await ownSession(tx, caller, input.session);
    const repo = input.owner ? `${input.owner}/${input.repo}` : input.repo;
    // A Mac writes an accent in a name as two characters, Linux as one.
    const paths = [
      ...new Set([input.path, ...(input.also ?? [])].map((one) => one.normalize('NFC'))),
    ];
    const hashes = await hashFields(
      tx,
      ctx,
      workspaceId,
      paths.map((path) => `${repo}\n${path}`),
    );
    // Of two that change a file in the same moment, the second waits here and then finds the
    // first. In the order of the hashes, so that two reports of many files never wait for each other.
    const all = literal(`{${[...hashes].sort().join(',')}}`);
    await tx.execute(sql`
      select pg_advisory_xact_lock(hashtextextended(o.hash, 0))
        from (select hash from unnest(${all}::text[]) hash order by hash) o`);
    await tx.execute(sql`
      insert into agent_files (workspace_id, session_id, path_hash, branch)
      select app_workspace_id(), ${literal(id)}, hash, ${input.branch ?? null}
        from unnest(${all}::text[]) hash
      on conflict (session_id, path_hash) do update set at = now(), branch = excluded.branch`);
    // Asked once whether the key is for one folder, not reread from the session: such a key meets its
    // person's own agents alone even if the fixed address opens in between.
    const changers = await newTo(tx, id, all, caller.pathPrefix !== null);
    const me = changers.find((one) => one.id === id) as Changer;
    const byHash = othersByFile(changers, id);
    const files = paths.flatMap((path, i) => {
      const hash = hashes[i] as string;
      const others = byHash.get(hash);
      return others ? [{ path, hash, others }] : [];
    });
    if (files.length > 0) await tell(tx, ctx, caller, input.repo, me, files);
    return paths.length;
  });
}

/** The others of each file by hash, in order, one pass over the rows. */
export function othersByFile<Row extends { hash: string; id: string }>(
  rows: Row[],
  me: string,
): Map<string, Row[]> {
  const byHash = new Map<string, Row[]>();
  for (const one of rows) {
    if (one.id === me) continue;
    const others = byHash.get(one.hash);
    if (others) others.push(one);
    else byHash.set(one.hash, [one]);
  }
  return byHash;
}

/**
 * This session, and per file the live ones it was not told of and may know of, newest first. None for a file
 * more than FEW changed, counting itself and those told: those pairs stay untold until enough end. The one
 * that started it and what it started (pieces, sub-agents) are left out and not counted, as are a piece's
 * sub-agents for its starter; a piece of a piece and two pieces of one orchestrator are told. `ownOnly`: a
 * folder key meets its person's own agents alone.
 */
async function newTo(
  tx: Tx,
  id: string,
  hashes: ReturnType<typeof literal>,
  ownOnly: boolean,
): Promise<Changer[]> {
  // The policy of agent_sessions leaves out the hidden ones of other people, and a hidden one meets its
  // person's own agents alone (agent_own in sql/420-agent-messages.sql, as write_agent_notice asks it).
  // A team agent that a fixed address names sees that address and still meets it here no more than before.
  return tx.execute<Changer>(sql`
    select c.path_hash as hash, c.id, c.address, c.parent_id as "parentId", c.person_id as "personId",
           agent_session_reader(c.id) as "readerId", c.job_id as "jobId",
           p.display_name as who, c.branch,
           extract(epoch from now() - c.at)::float8 as ago,
           c.task_enc as "taskEnc", c.hidden, access_rules_active() as ruled, c.fixed,
           coalesce(agent_own(c.my_person, c.my_key, c.person_id, agent_session_reader(c.id)), false) as own
      from (select f.path_hash, f.branch, f.at, s.id, s.address, s.parent_id, s.person_id, s.task_enc, s.fixed,
                   coalesce(s.job_id, s.root_id) as job_id, s.private or s.limited as hidden,
                   me.person_id as my_person, me.principal_id as my_key,
                   count(*) over (partition by f.path_hash) as changers
              from agent_sessions me
              join agent_sessions top on top.id = me.root_id
              join agent_files f on f.workspace_id = app_workspace_id()
                                   and f.path_hash = any (${hashes}::text[])
              join agent_sessions s on s.id = f.session_id
              join agent_sessions r on r.id = s.root_id
             where me.workspace_id = app_workspace_id() and me.id = ${literal(id)}
               and (s.id = me.id
                    or (not ${hasEnded(sql`s`, sql`r`)}
                        and s.parent_id is distinct from me.id and me.parent_id is distinct from s.id
                        and s.root_id <> me.id and me.root_id <> s.id
                        and r.parent_id is distinct from me.id and top.parent_id is distinct from s.id
                        and (${ownOnly ? sql`false` : sql`not (me.private or me.limited or top.private or top.limited)`}
                             or agent_own(me.person_id, me.principal_id, s.person_id, agent_session_reader(s.id)))
                        and (not (s.private or s.limited)
                             or agent_own(s.person_id, s.principal_id, me.person_id, agent_session_reader(me.id)))))) c
      left join principals p on p.id = c.person_id
     where c.id = ${literal(id)}
        or (c.changers <= ${sql.raw(String(FEW))}
            and not exists (select 1 from agent_overlaps o
                             where o.first_id = least(${literal(id)}, c.id)
                               and o.second_id = greatest(${literal(id)}, c.id)
                               and o.path_hash = c.path_hash))
     order by c.at desc, c.id`);
}

/**
 * Notes the pairs and writes the notices: one per other about the files it changed too, and one to `me` about
 * all that changed the same. `files` in report order, each with the others new to it.
 */
async function tell(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  repo: string,
  me: Changer,
  files: { path: string; hash: string; others: Changer[] }[],
): Promise<void> {
  const { workspaceId } = caller;
  const pairs = files.flatMap(({ hash, others }) => others.map((other) => [other.id, hash]));
  await tx.execute(sql`
    insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
    select app_workspace_id(), least(o.id, ${me.id}::uuid), greatest(o.id, ${me.id}::uuid), o.hash
      from unnest(${`{${pairs.map(([id]) => id).join(',')}}`}::uuid[],
                  ${`{${pairs.map(([, hash]) => hash).join(',')}}`}::text[]) o(id, hash)
    on conflict do nothing`);

  /** Each of the others as its newest change has it, and the files it changed too. */
  const theirs = new Map<string, { other: Changer; paths: string[] }>();
  for (const { path, others } of files) {
    for (const other of others) {
      const known = theirs.get(other.id);
      if (known === undefined) theirs.set(other.id, { other, paths: [path] });
      else {
        known.paths.push(path);
        if (other.ago < known.other.ago) known.other = other;
      }
    }
  }
  /** All of them, newest change first, for the one notice to `me`. */
  const all = [...theirs.values()].sort(
    ({ other: one }, { other: two }) => one.ago - two.ago || (one.id < two.id ? -1 : 1),
  );
  const letters = await withFieldDecrypter(tx, ctx, workspaceId, (decrypt) => {
    // A task line can hold what a rule keeps from whoever reads it, and nobody checks it. Nor the
    // branch: it is whatever the session wrote there, up to 300 characters.
    const mayHide = (reader: Changer, one: Changer) =>
      one.ruled &&
      (one.personId !== reader.personId ||
        (reader.readerId !== reader.personId && reader.readerId !== one.readerId));
    const about = (
      reader: Changer,
      paths: string[],
      changers: { other: Changer; paths?: string[] }[],
    ) =>
      overlapText(
        { repo, path: paths[0] as string, also: paths.slice(1) },
        changers.slice(0, NAMED).map(({ other: one, paths: own }) => ({
          ...one,
          relation: relationOf(reader, one),
          branch: mayHide(reader, one) ? null : one.branch,
          task:
            one.taskEnc === null || mayHide(reader, one)
              ? null
              : decrypt(TASK_COLUMN, one.id, one.taskEnc),
          ...(own && { files: own.length }),
        })),
        changers.length - NAMED,
      );
    // A fixed address can close later and a folder key then reads only its owner's agents' mail. A notice is
    // stored with one of those it names, so it names own-person agents or others, never both.
    const lots = me.fixed
      ? [all.filter(({ other }) => other.own), all.filter(({ other }) => !other.own)]
      : [all];
    return [
      // The notice to `me` names them all and whoever may read its talk reads it on the board, so with a
      // hidden one it goes into that one's talk.
      ...lots
        .filter((lot) => lot.length > 0)
        .map((lot) => ({
          to: me,
          other: (lot.find(({ other }) => other.hidden) ?? lot[0])?.other as Changer,
          text: about(
            me,
            lot === all
              ? files.map(({ path }) => path)
              : files
                  .filter(({ others }) =>
                    others.some(({ id }) => lot.some((one) => one.other.id === id)),
                  )
                  .map(({ path }) => path),
            lot,
          ),
        })),
      ...[...theirs.values()].map(({ other, paths }) => ({
        to: other,
        other: me,
        text: about(other, paths, [{ other: me }]),
      })),
    ];
  });

  const sealed = await Promise.all(
    letters.map(async (letter) => {
      const id = randomUUID();
      const text = await encryptField(tx, ctx, workspaceId, TEXT_COLUMN, id, letter.text);
      return { ...letter, id, sealed: Buffer.from(text) };
    }),
  );
  const notices = await Promise.all(
    sealed.map(async (letter) => ({
      ...letter,
      // From `me` to the other one for both of a pair: they are one talk, and only `me` is locked.
      placed: await placeMessage(tx, ctx, workspaceId, {
        from: me,
        to: letter.to === me ? letter.other : letter.to,
        kind: 'notice',
        questionId: null,
        text: letter.text,
      }),
    })),
  );
  await Promise.all(
    notices.map(({ id, to, other, sealed: text, placed }) =>
      tx.execute(sql`
        select write_agent_notice(${id}, ${to.id}, ${other.id}, ${text}, ${placed.talkId},
                                  ${placed.jobId}, ${placed.audienceId})`),
    ),
  );
  // In this order, as sendMessage does: who waits for the log's lock then holds no talk and no job.
  await Promise.all([
    ...notices.map(({ id, text }) => writeWords(tx, id, text)),
    recordAudit(tx, caller, {
      action: 'message.send',
      resourceKind: 'agent_message',
      resourceId: notices[0]?.id ?? null,
      detail: { kind: 'notice', fromId: me.id, toIds: [...theirs.keys()] },
    }),
    ...notices.map(({ id }) => countMessage(tx, id)),
  ]);
}
