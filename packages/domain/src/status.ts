// One answer to "is it fine?" (task 35): GET status, the admin page's Status and onebrain status
// all show what getStatus finds, so a problem shows in all three, and goes away there by itself.
import { readFile, stat } from 'node:fs/promises';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { accessCheckDownSince, CHECK_WAITS } from './access-rules/down.ts';
import { admitsNobody } from './access-rules/rules.ts';
import { requireScope } from './agents/scopes.ts';
import { recordAudit } from './audit/record.ts';
import { overCap } from './models/cap.ts';
import { centsOf, monthStart } from './models/usage.ts';
import type { Ctx } from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The backup takes a full copy each night: one older than this missed a night. */
const FULL_LATE_MS = 26 * HOUR;
/** The restore test runs each Sunday: one older than this missed one. */
const TEST_LATE_MS = 9 * DAY;
/** The backup service writes its state each minute: an older one means it does not run. */
const STATE_LATE_MS = 2 * HOUR;
/** How long learning may wait for its model, and sessions to be read, before a person looks. */
const WAIT_MS = HOUR;
/** Of a new memory for its check against the access rules: nothing new reaches the team meanwhile. */
const CHECK_WAIT_MS = HOUR / 6;
/** A machine is new this long after its newest key: new access its person should know. */
const NEW_MS = 14 * DAY;

/**
 * What the backup service of a self-hosted server writes (deploy/selfhost/onebrain-backup), or a
 * nightly backup the operator set up another way. Null means never.
 */
const when = z.iso.datetime({ offset: true }).nullable().default(null);
const BackupFile = z.object({
  // `always`: each minute, by a service that runs all the time, the self-hosted one, which does not
  // say so. `nightly`: when a night's backup ends, so lastFullAt tells what the file's age would.
  written: z.enum(['always', 'nightly']).default('always'),
  // Whether anything restores the newest copy to see that it works.
  restoreTests: z.boolean().default(true),
  lastFullAt: when,
  lastFullOk: z.boolean().nullable().default(null),
  lastWalAt: when,
  lastTestAt: when,
  lastTestOk: z.boolean().nullable().default(null),
  lastTestSeconds: z.number().nullable().default(null),
  // A code of FAILING, or from a nightly backup the sentence itself.
  failing: z.string().nullable().default(null),
  since: when,
  // What the index search walks lacks (deploy/selfhost/onebrain-search-index), in a sentence. From a
  // self-hosted server with how many vectors and how much disk the whole server has.
  searchIndex: z.string().max(300).nullable().default(null),
});
type BackupState = z.infer<typeof BackupFile>;

/** `managed` false: this server's backups are kept some other way (no BACKUP_STATUS_FILE). */
export type StatusBackups = {
  managed: boolean;
  /** When the backup service last wrote its state. */
  reportedAt: string | null;
  lastFullAt: string | null;
  lastFullOk: boolean | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  /** False: nothing tests the backups here. Null: not known. */
  restoreTests: boolean | null;
  failing: string | null;
  since: string | null;
};
export type StatusLearning = {
  enabled: boolean;
  paused: 'cap' | 'endpoint' | null;
  /** Since when it waits for its model. */
  pausedSince: string | null;
  costCents: number;
  capCents: number | null;
};
/** Sessions not sent to a model yet, an estimate from EXACT_BELOW on (count.ts), and when the oldest came. */
export type StatusSessions = { waiting: number; since: string | null };
/** A person's agent that holds a live key: what acts for them from a machine. */
export type StatusMachine = {
  id: string;
  name: string;
  /** Its person's email; null once they left the team. */
  person: string | null;
  /** When its newest live key was made. */
  joinedAt: string;
  lastSeenAt: string | null;
  /** Null until it captures with a key that notes it (agent_keys.last_captured_at). */
  lastCaptureAt: string | null;
  isNew: boolean;
};
export type Status = {
  ok: boolean;
  problems: string[];
  machines: StatusMachine[];
  backups?: StatusBackups;
  learning?: StatusLearning;
  sessions?: StatusSessions;
};

/** The state file as read: not set, missing, not what the service writes, or its state. */
type Read =
  | { kind: 'unmanaged' }
  | { kind: 'missing' }
  | { kind: 'broken'; at: Date | null }
  | { kind: 'read'; at: Date; state: BackupState };

const SEE_LOG = "see the backup service's log on the server.";
const SEE_JOURNAL = 'see journalctl -u onebrain-backup on the server.';
/** Each `failing` of the backup service, in a sentence. */
const FAILING: Record<string, string> = {
  wal_behind: 'Changes have waited over 15 minutes to reach the backup, and fill the disk',
  full_failed: 'The last full backup failed',
  check_failed: 'The backup cannot be reached, or changes do not arrive there',
  database_unreachable: 'The restore test cannot read the live database',
  test_no_disk: 'The restore test needs free disk of the size of the database and 10% more',
  test_restore_failed: 'The newest backup cannot be restored',
  test_not_consistent: 'Postgres does not start on the restored backup',
  test_data_missing: 'The restored backup lacks data the live database has',
  test_index_broken: 'An index of the restored backup does not match its table',
  test_failed: 'The restore test was cut off',
};
/** The failings that already say the restore test failed, each in its own words. */
const TEST_FAILINGS = new Set(['database_unreachable', 'test_no_disk', 'test_failed']);

/** Never throws: a file that cannot be read is a problem to show, not an error. */
async function readBackups(file: string | undefined): Promise<Read> {
  if (!file) return { kind: 'unmanaged' };
  let at: Date;
  try {
    at = (await stat(file)).mtime;
  } catch {
    return { kind: 'missing' };
  }
  try {
    const parsed = BackupFile.safeParse(JSON.parse(await readFile(file, 'utf8')));
    return parsed.success ? { kind: 'read', at, state: parsed.data } : { kind: 'broken', at };
  } catch {
    return { kind: 'broken', at };
  }
}

const ageOf = (now: number, at: string | Date | null) =>
  at === null ? Number.POSITIVE_INFINITY : now - new Date(at).getTime();

/** The backup's problems, the most urgent first. `serverAge`: since the server's first team. */
function backupProblems(read: Read, now: number, serverAge: number): string[] {
  if (read.kind === 'unmanaged') return [];
  if (read.kind === 'missing')
    return ['The backup service has not reported yet: check that it runs.'];
  if (read.kind === 'broken') {
    return [
      'Backups cannot be read: the backup service wrote a state file this server does not understand.',
    ];
  }
  const { state, at } = read;
  const nightly = state.written === 'nightly';
  const seeLog = nightly ? SEE_JOURNAL : SEE_LOG;
  const problems: string[] = [];
  if (!nightly && ageOf(now, at) > STATE_LATE_MS) {
    problems.push('The backup service has not reported for over 2 hours: check that it runs.');
  }
  const failing = state.failing;
  if (failing !== null && nightly) problems.push(failing);
  else if (failing !== null) {
    // A code this server does not know yet is named, but only as the service writes codes.
    const code = /^[a-z_]{1,40}$/.test(failing) ? failing : 'unknown';
    problems.push(`${FAILING[code] ?? `The backup reports ${code}`}: ${SEE_LOG}`);
  }
  if (serverAge > FULL_LATE_MS && ageOf(now, state.lastFullAt) > FULL_LATE_MS) {
    problems.push(
      state.lastFullAt === null
        ? `No full backup has worked yet: ${seeLog}`
        : `No full backup has worked in the last 26 hours: ${seeLog}`,
    );
  }
  const testSaid = failing !== null && (failing.startsWith('test_') || TEST_FAILINGS.has(failing));
  if (state.lastTestOk === false && !testSaid) {
    problems.push(`The last restore test failed: ${SEE_LOG}`);
  }
  if (
    state.restoreTests &&
    serverAge > TEST_LATE_MS &&
    ageOf(now, state.lastTestAt) > TEST_LATE_MS
  ) {
    problems.push(
      state.lastTestAt === null
        ? `No restore test has passed yet: ${SEE_LOG}`
        : `No restore test has passed in the last 9 days: ${SEE_LOG}`,
    );
  }
  // Every member of every workspace reads this, and the numbers of the whole server are in the log.
  if (state.searchIndex !== null) {
    problems.push(
      nightly ? state.searchIndex : `The search index could not be built or renewed: ${SEE_LOG}`,
    );
  }
  return problems;
}

function backupsOf(read: Read): StatusBackups {
  const state = read.kind === 'read' ? read.state : null;
  const at = read.kind === 'read' || read.kind === 'broken' ? read.at : null;
  return {
    managed: read.kind !== 'unmanaged',
    reportedAt: at?.toISOString() ?? null,
    lastFullAt: state?.lastFullAt ?? null,
    lastFullOk: state?.lastFullOk ?? null,
    lastTestAt: state?.lastTestAt ?? null,
    lastTestOk: state?.lastTestOk ?? null,
    restoreTests: state?.restoreTests ?? null,
    failing: state?.failing ?? null,
    since: state?.since ?? null,
  };
}

/** What loop_overview_state() answers (301-model-usage-days.sql): any member may read it. */
type LoopState = {
  enabled: boolean;
  paused_reason: 'cap' | 'endpoint' | null;
  monthly_cap_cents: number | null;
  month_cost_microusd: string | number; // bigint arrives as a string
  in_flight_microusd: string | number;
};
/** What status_facts() answers (395-status.sql). */
type Facts = {
  model_down_since: string | Date | null;
  model_failed_at: string | Date | null;
  sessions_waiting: number;
  waiting_since: string | Date | null;
  server_since: string | Date | null;
};
type MachineRow = {
  id: string;
  name: string;
  person: string | null;
  joined_at: string | Date;
  last_seen_at: string | Date | null;
  last_capture_at: string | Date | null;
};

const isoOf = (at: string | Date | null) => (at === null ? null : new Date(at).toISOString());

/**
 * The machines the caller may see, the newest first: every person's for an admin, else those of
 * whom the caller acts for. A machine whose keys all ended acts for nobody, so it is not listed.
 */
async function machinesOf(tx: Tx, caller: Caller, admin: boolean, now: number) {
  const ws = caller.workspaceId;
  const rows = await tx.execute<MachineRow>(sql`
    select a.id, a.display_name as name, o.email as person,
           max(k.created_at) filter (where k.revoked_at is null
             and (k.expires_at is null or k.expires_at > now())) as joined_at,
           max(k.last_used_at) as last_seen_at, max(k.last_captured_at) as last_capture_at
      from principals a
      join agent_keys k on k.workspace_id = a.workspace_id and k.agent_principal_id = a.id
      left join principals o on o.id = a.owner_principal_id
     where a.workspace_id = ${ws} and a.kind = 'agent' and a.owner_kind = 'user'
       and a.deleted_at is null
       ${admin ? sql`` : sql`and a.owner_principal_id = ${caller.actsAs}`}
     group by a.id, a.display_name, o.email
    having count(*) filter (where k.revoked_at is null
             and (k.expires_at is null or k.expires_at > now())) > 0
     order by joined_at desc, a.display_name`);
  return rows.map(
    (row): StatusMachine => ({
      id: row.id,
      name: row.name,
      person: row.person,
      joinedAt: new Date(row.joined_at).toISOString(),
      lastSeenAt: isoOf(row.last_seen_at),
      lastCaptureAt: isoOf(row.last_capture_at),
      isNew: ageOf(now, row.joined_at) < NEW_MS,
    }),
  );
}

/** What the access rules keep from everybody, or from all but one person, without anyone's choice. */
type RuleFacts = { on: boolean; closed: number; unseen: string[] };
/** For an admin alone: that there is a rule at all is not for a member to know. */
async function ruleFactsOf(tx: Tx, workspaceId: string): Promise<RuleFacts> {
  const [facts] = await tx.execute<RuleFacts>(sql`
    select access_rules_active() as on, array(select agents_unseen()) as unseen,
           (select count(*)::int from access_rules r
             where r.workspace_id = ${workspaceId} and r.state = 'active' and ${admitsNobody}) as closed`);
  return facts ?? { on: false, closed: 0, unseen: [] };
}
const AND = new Intl.ListFormat('en-GB', { type: 'conjunction' });

function ruleProblems({ on, closed, unseen }: RuleFacts, enabled: boolean): string[] {
  const problems: string[] = [];
  if (on && !enabled) {
    problems.push(
      'Learning is off while an access rule is on: every new memory in a shared folder shows only to the person it came from. Switch learning on in Settings.',
    );
  }
  if (closed > 0) {
    problems.push(
      closed === 1
        ? 'An access rule that is on lets nobody in, so nobody sees what it covers: pick people for it in Access rules.'
        : `${closed} access rules that are on let nobody in, so nobody sees what they cover: pick people for them in Access rules.`,
    );
  }
  if (unseen.length > 0) {
    const them = unseen.length === 1 ? unseen[0] : 'each of them';
    problems.push(
      `Nobody can see some of what ${AND.format(unseen)} saved: pick who looks after ${them} in Agents and keys.`,
    );
  }
  return problems;
}

/**
 * A paused key still signs in and reads, so its own status must say that saves are refused, with the command
 * an admin types to resume it.
 */
function keyPausedProblem(caller: Caller): string {
  const since = `${(caller.keyPausedAt as string).slice(0, 16).replace('T', ' ')} UTC`;
  return `This machine's key is paused since ${since}, after many deletions in a short time: it still reads and searches, and every save and every message is refused. A workspace admin resumes it: onebrain admin keys resume ${caller.displayName} ${caller.keyId ?? '<key id>'}`;
}

/**
 * Whether anything needs a person, in short sentences. Anyone with a sign-in gets their machines (an admin
 * all). An admin who is a person also gets backup state, cost against the cap, why learning is paused and
 * sessions waiting. Only that admin is told of waiting sessions, memories waiting for the access-rule check
 * and what the rules keep from everybody: anyone else gets the same answer whether or not something hidden
 * waits or any rule exists.
 */
export async function getStatus(ctx: Ctx, caller: Caller): Promise<Status> {
  requireScope(caller, 'read');
  const admin = caller.kind === 'user' && caller.role === 'admin';
  const read = await readBackups(ctx.env.BACKUP_STATUS_FILE);
  const now = Date.now();
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [loop] = await tx.execute<LoopState>(
      sql`select * from loop_overview_state(${monthStart(new Date(now)).toISOString()}::timestamptz)`,
    );
    const [facts] = await tx.execute<Facts>(sql`select * from status_facts()`);
    // What waits may be hidden from a member, and that it exists is not theirs to know either: only
    // an admin is told that sessions or memories wait.
    const waitingSince = admin ? (facts?.waiting_since ?? null) : null;
    const checkDownSince = admin ? await accessCheckDownSince(tx) : null;
    const rules = admin ? await ruleFactsOf(tx, caller.workspaceId) : null;
    const machines = await machinesOf(tx, caller, admin, now);

    // getLoopOverview's rule (loop/overview.ts) on the same numbers, so every screen agrees.
    const enabled = loop?.enabled ?? false;
    const spent = Number(loop?.month_cost_microusd ?? 0);
    const inFlight = Number(loop?.in_flight_microusd ?? 0);
    const capCents = loop?.monthly_cap_cents ?? null;
    const capWait = inFlight > 0 && loop?.paused_reason === 'cap';
    const paused = !enabled
      ? null
      : overCap(spent + inFlight, capCents) || capWait
        ? 'cap'
        : loop?.paused_reason === 'endpoint'
          ? 'endpoint'
          : null;
    const downSince = paused === 'endpoint' ? (facts?.model_down_since ?? null) : null;
    const overdue = (since: string | Date | null, limit = WAIT_MS) =>
      since !== null && ageOf(now, since) > limit;
    // Between two tries of a batch no pause is on, so a failure within the hour counts as one: the
    // next try is less than an hour after the last (tick/queue-extractions.ts).
    const modelDown =
      paused === 'endpoint' ||
      (paused === null && ageOf(now, facts?.model_failed_at ?? null) <= WAIT_MS);

    const problems = backupProblems(read, now, ageOf(now, facts?.server_since ?? null));
    // First: it is what stops the one who asks. The sign-in read the pause, so this writes nothing
    // to find out, and only the key itself is told (a person's caller has none).
    if (caller.keyPausedAt !== undefined) problems.unshift(keyPausedProblem(caller));
    if (paused === 'cap') {
      problems.push(
        `Learning is paused: this month's spending cap is reached. An admin can raise it in Settings.${
          rules?.on
            ? ' Until then every new memory in a shared folder shows only to the person it came from.'
            : ''
        }`,
      );
    }
    // One of the two: while the model is down, sessions wait for it, and that is the one to fix. A
    // batch's pause never gets an hour old, so what waits for the model counts too.
    if (overdue(downSince) || (modelDown && overdue(waitingSince))) {
      problems.push(
        'Learning has waited over an hour: its model does not answer. An admin can pick another in Settings.',
      );
    } else if (enabled && paused === null && overdue(waitingSince)) {
      problems.push(
        'Sessions have waited over an hour to be read: check that the worker runs and that learning has a model.',
      );
    }
    if (overdue(checkDownSince, CHECK_WAIT_MS)) problems.push(CHECK_WAITS);
    if (rules) problems.push(...ruleProblems(rules, enabled));

    await recordAudit(tx, caller, {
      action: 'status.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { ok: problems.length === 0, problems: problems.length },
    });
    const status: Status = { ok: problems.length === 0, problems, machines };
    if (!admin) return status;
    return {
      ...status,
      backups: backupsOf(read),
      learning: {
        enabled,
        paused,
        pausedSince: isoOf(downSince),
        costCents: centsOf(spent),
        capCents,
      },
      sessions: { waiting: Number(facts?.sessions_waiting ?? 0), since: isoOf(waitingSince) },
    };
  });
}
