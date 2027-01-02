// GET status's one function (task 35): every problem the admin page, the route and onebrain status
// show comes from getStatus, on the real database, and goes away by itself once it is fixed.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBatches } from '../src/loop/batches.ts';
import { queueOldSources } from '../src/loop/old-sources.ts';
import { queueExtractions } from '../src/loop/tick/queue-extractions.ts';
import { reportOutcome } from '../src/models/chain.ts';
import { EndpointTrouble } from '../src/models/errors.ts';
import { createSource } from '../src/sources/create.ts';
import { getStatus } from '../src/status.ts';
import type { Ctx, LoopDeps } from '../src/types.ts';
import { loopFixture } from './loop/helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const iso = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

let fx: Awaited<ReturnType<typeof loopFixture>>;
let dir = '';
const file = () => join(dir, 'backup.json');
/** The fixture's context with the backup's state file set, as `onebrain server up` sets it. */
const managed = (): Ctx => ({ ...fx.ctx, env: { ...fx.ctx.env, BACKUP_STATUS_FILE: file() } });

/** A healthy backup's state: a copy of last night, a restore test of Sunday. */
const healthy = () => ({
  lastFullAt: iso(ago(5 * HOUR)),
  lastFullOk: true,
  lastWalAt: iso(ago(60_000)),
  lastTestAt: iso(ago(3 * DAY)),
  lastTestOk: true,
  lastTestSeconds: 42,
  failing: null,
  since: null,
});
/** Writes the state file, `age` old. */
const writeState = (state: unknown, age = 30_000) => {
  writeFileSync(file(), typeof state === 'string' ? state : JSON.stringify(state));
  const at = ago(age);
  utimesSync(file(), at, at);
};

/** How long ago the server got its first team: a young server owes no backup yet. */
const serverAge = (ms: number) =>
  fx.admin.execute(sql`update workspaces set created_at = ${ago(ms).toISOString()}::timestamptz`);

type Key = {
  joinedAgo?: number;
  usedAgo?: number;
  capturedAgo?: number;
  expiredAgo?: number;
  revoked?: boolean;
};
/** A machine of `owner`: an agent they own, with one key. */
async function machine(owner: string, name: string, options: Key = {}): Promise<string> {
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${fx.kenso}, 'user', ${owner}) returning id`);
  await key(id, options);
  return id;
}
const before = (ms: number | undefined) => (ms === undefined ? null : ago(ms).toISOString());
/** One more key of `agent`, made `joinedAgo`. Answers its key id. */
async function key(agent: string, { joinedAgo = 30 * DAY, revoked = false, ...at }: Key = {}) {
  const keyId = randomBytes(6).toString('hex');
  await fx.admin.execute(sql`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, created_at,
                            last_used_at, last_captured_at, expires_at, revoked_at)
    values (${fx.kenso}, ${agent}, ${keyId}, ${randomBytes(32).toString('hex')},
            array['read', 'write', 'remember'], ${before(joinedAgo)}::timestamptz,
            ${before(at.usedAgo)}::timestamptz, ${before(at.capturedAgo)}::timestamptz,
            ${before(at.expiredAgo)}::timestamptz, ${revoked ? before(0) : null}::timestamptz)`);
  return keyId;
}
/** The caller a machine's key signs in as: it acts for `person`. */
const asMachineOf = (person: Caller, id: string, name: string, keyId = 'abcdefabcdef'): Caller => ({
  ...person,
  principalId: id,
  kind: 'agent',
  displayName: name,
  email: null,
  ownerPrincipalId: person.principalId,
  actsAs: person.principalId,
  keyId,
});
/** A session that came `age` ago, and its extraction row in `state`, or none. */
async function session(age: number, state: 'queued' | 'submitted' | 'done' | null) {
  const id = await fx.addSource('a session', { ageMinutes: age / 60_000 });
  if (state) {
    await fx.admin.execute(sql`insert into extractions (workspace_id, source_item_id, ordinal, state, created_at)
      values (${fx.kenso}, ${id}, 0, ${state}, ${ago(age).toISOString()}::timestamptz)`);
  }
  return id;
}
const spend = (microUsd: number) =>
  fx.admin.execute(sql`insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read,
      input_tokens, cached_tokens, output_tokens, cost_microusd, batch, at)
    values (${fx.kenso}, 'extract', 'fake', 'fake-model', 0, 0, 0, 0, ${microUsd}, false, now())`);
const loop = (set: {
  paused?: 'cap' | 'endpoint' | null;
  since?: Date;
  failed?: Date;
  cap?: number;
}) =>
  fx.admin.execute(sql`update loop_settings set paused_reason = ${set.paused ?? null},
    endpoint_failed_at = ${set.failed?.toISOString() ?? null}::timestamptz,
    updated_at = ${(set.since ?? new Date()).toISOString()}::timestamptz,
    monthly_cap_cents = ${set.cap ?? 500} where workspace_id = ${fx.kenso}`);

beforeAll(async () => {
  fx = await loopFixture();
  dir = mkdtempSync(join(tmpdir(), 'onebrain-status-'));
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await fx?.close();
});
beforeEach(async () => {
  for (const table of ['model_usage', 'extractions', 'agent_keys', 'source_items']) {
    await fx.admin.execute(sql.raw(`delete from ${table}`));
  }
  await fx.admin.execute(
    sql`delete from principals where kind = 'agent' and owner_kind = 'user' and workspace_id = ${fx.kenso}`,
  );
  await loop({});
  await serverAge(60 * DAY);
  rmSync(file(), { force: true });
});

describe('who sees what', () => {
  it('answers an admin all is fine, with backups not managed here when no state file is set', async () => {
    const status = await getStatus(fx.ctx, fx.asAdmin);
    expect(status).toEqual({
      ok: true,
      problems: [],
      machines: [],
      backups: {
        managed: false,
        reportedAt: null,
        lastFullAt: null,
        lastFullOk: null,
        lastTestAt: null,
        lastTestOk: null,
        restoreTests: null,
        failing: null,
        since: null,
      },
      learning: { enabled: true, paused: null, pausedSince: null, costCents: 0, capCents: 500 },
      sessions: { waiting: 0, since: null },
    });
  });

  it('gives a member their own machines and the problems, and no cost, no backups, no other machine', async () => {
    const mine = await machine(fx.a, 'a@laptop', { joinedAgo: 3 * DAY, usedAgo: HOUR });
    await machine(fx.b, 'b@desk');
    await spend(6_000_000); // over the cap of 500 cents
    const status = await getStatus(fx.ctx, fx.asA);
    expect(Object.keys(status).sort()).toEqual(['machines', 'ok', 'problems']);
    expect(status.machines.map((one) => one.id)).toEqual([mine]);
    expect(status.ok).toBe(false);
    expect(status.problems.join(' ')).not.toMatch(/\$|cent|\d/);
  });

  it('shows an admin every machine with its person, the day it joined, when it was last used and captured', async () => {
    const old = await machine(fx.a, 'a@laptop', { joinedAgo: 40 * DAY, usedAgo: 2 * HOUR });
    const fresh = await machine(fx.b, 'b@desk', { joinedAgo: 2 * DAY });
    // Its last capture is the newest of its keys', one that ended too.
    await key(old, { joinedAgo: 50 * DAY, capturedAgo: 5 * HOUR, revoked: true });
    await key(old, { joinedAgo: 41 * DAY, capturedAgo: 9 * HOUR });
    const { machines } = await getStatus(fx.ctx, fx.asAdmin);
    // The newest first: a machine that just joined is the one to look at.
    expect(machines).toEqual([
      {
        id: fresh,
        name: 'b@desk',
        person: 'b@test',
        joinedAt: expect.any(String),
        lastSeenAt: null,
        lastCaptureAt: null,
        isNew: true,
      },
      {
        id: old,
        name: 'a@laptop',
        person: 'a@test',
        joinedAt: expect.any(String),
        lastSeenAt: expect.any(String),
        lastCaptureAt: expect.any(String),
        isNew: false,
      },
    ]);
    const captured = Date.now() - Date.parse(machines[1]?.lastCaptureAt ?? '');
    expect(Math.round(captured / HOUR)).toBe(5);
    expect(Date.parse(machines[1]?.joinedAt ?? '')).toBeLessThan(ago(39 * DAY).getTime());
  });

  it('marks a machine new for 14 days after its newest key, which is new access', async () => {
    const laptop = await machine(fx.a, 'a@laptop', { joinedAgo: 15 * DAY });
    expect((await getStatus(fx.ctx, fx.asA)).machines[0]?.isNew).toBe(false);
    await key(laptop, { joinedAgo: 13 * DAY });
    expect((await getStatus(fx.ctx, fx.asA)).machines[0]?.isNew).toBe(true);
  });

  it('lists no machine whose keys all ended: one disconnected goes away by itself', async () => {
    await machine(fx.a, 'a@old', { revoked: true });
    await machine(fx.a, 'a@expired', { expiredAgo: 60_000 });
    expect((await getStatus(fx.ctx, fx.asA)).machines).toEqual([]);
  });

  it("answers a machine's own key with its person's machines and nothing an admin sees, its person an admin or not", async () => {
    const own = await machine(fx.adminId, 'admin@laptop');
    await machine(fx.a, 'a@laptop');
    const status = await getStatus(fx.ctx, asMachineOf(fx.asAdmin, own, 'admin@laptop'));
    expect(Object.keys(status).sort()).toEqual(['machines', 'ok', 'problems']);
    expect(status.machines.map((one) => one.name)).toEqual(['admin@laptop']);
  });

  // DEV-35730: with a paused key every save and message is refused with key_paused, while
  // `onebrain status` said "The server: all is fine".
  it('tells a paused key that it is paused, since when and who resumes it, and nobody else', async () => {
    const laptop = await machine(fx.a, 'a@laptop');
    const keyId = await key(laptop);
    const asLaptop = asMachineOf(fx.asA, laptop, 'a@laptop', keyId);
    expect(await getStatus(fx.ctx, asLaptop)).toMatchObject({ ok: true, problems: [] });
    const paused = { ...asLaptop, keyPausedAt: '2026-12-27T22:55:14.116Z' };
    const status = await getStatus(fx.ctx, paused);
    expect(status).toMatchObject({
      ok: false,
      problems: [
        `This machine's key is paused since 2026-12-27 22:55 UTC, after many deletions in a short time: it still reads and searches, and every save and every message is refused. A workspace admin resumes it: onebrain admin keys resume a@laptop ${keyId}`,
      ],
    });
    // Reading it changes nothing: the key is as it was, and its person is told nothing of it.
    const [row] = await fx.admin.execute<{ paused_at: unknown }>(
      sql`select paused_at from agent_keys where key_id = ${keyId}`,
    );
    expect(row?.paused_at).toBeNull();
    expect(await getStatus(fx.ctx, fx.asA)).toMatchObject({ ok: true, problems: [] });
  });

  it("notes a machine's capture at its key, at most once a minute, with no access event, and at no other key", async () => {
    const laptop = await machine(fx.a, 'a@laptop', { revoked: true });
    const keyId = await key(laptop);
    const desk = await machine(fx.a, 'a@desk', { revoked: true });
    const deskKey = await key(desk);
    const asLaptop = asMachineOf(fx.asA, laptop, 'a@laptop', keyId);
    const capture = (caller: Caller, content = 'user: hello') =>
      createSource(fx.ctx, caller, { kind: 'session', content, visibility: 'private' });
    const lastCapture = async (id: string) => {
      const { machines } = await getStatus(fx.ctx, fx.asA);
      return Date.parse(machines.find((one) => one.id === id)?.lastCaptureAt ?? '');
    };
    const setBack = (seconds: number) =>
      fx.one<{ at: string }>(sql`update agent_keys
        set last_captured_at = now() - make_interval(secs => ${seconds}) where key_id = ${keyId}
        returning last_captured_at as at`);

    await capture(fx.asA); // a person's own capture is no machine's
    expect(await lastCapture(laptop)).toBeNaN();
    const { seq } = await fx.one<{ seq: string }>(sql`select max(seq) as seq from audit_events`);
    await capture(asLaptop);
    expect(await lastCapture(laptop)).toBeGreaterThan(Date.now() - 60_000);
    const recent = await setBack(30);
    await capture(asLaptop);
    expect(await lastCapture(laptop)).toBe(new Date(recent.at).getTime());
    await setBack(90);
    await capture(asLaptop); // a repeat of the same text is a capture too
    expect(await lastCapture(laptop)).toBeGreaterThan(Date.now() - 60_000);

    // Only for the caller's own key, whatever id it is asked with.
    await withPrincipal(fx.ctx.db, asLaptop, (tx) =>
      tx.execute(sql`select touch_agent_key_capture(${deskKey})`),
    );
    expect(await lastCapture(desk)).toBeNaN();
    const access = await fx.admin.execute(sql`select 1 from audit_events
      where action = 'access.change' and resource_kind = 'agent_key' and detail ->> 'op' = 'update'
        and detail -> 'after' ->> 'key_id' = ${keyId} and seq > ${seq}`);
    expect(access).toHaveLength(0);
  });

  it("answers status_facts for the session's own workspace, to onebrain_app alone", async () => {
    await session(2 * HOUR, 'queued');
    await loop({ paused: 'endpoint', since: ago(2 * HOUR), failed: ago(2 * HOUR) });
    const facts = (caller: Caller) =>
      withPrincipal(fx.ctx.db, caller, async (tx) => [
        ...(await tx.execute(sql`select * from status_facts()`)),
      ]);
    expect(await facts(fx.asA)).toMatchObject([
      { sessions_waiting: 1, model_down_since: expect.anything() },
    ]);
    expect(await facts({ ...fx.asA, workspaceId: fx.other, workspaceSlug: 'other' })).toMatchObject(
      [{ sessions_waiting: 0, waiting_since: null, model_down_since: null, model_failed_at: null }],
    );
    const may = await fx.admin.execute<{ role: string }>(sql`
      select r.rolname as role from pg_roles r
       where r.rolname in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
         and has_function_privilege(r.rolname, 'status_facts()', 'execute')`);
    expect(may.map((row) => row.role)).toEqual(['onebrain_app']);
  });

  it('records one status.read event, with counts only', async () => {
    await getStatus(fx.ctx, fx.asA);
    const [event] = await fx.admin.execute<{ action: string; detail: unknown }>(
      sql`select action, detail from audit_events where workspace_id = ${fx.kenso} order by seq desc limit 1`,
    );
    expect(event).toEqual({ action: 'status.read', detail: { ok: true, problems: 0 } });
  });
});

describe('the backup', () => {
  const problems = async () => (await getStatus(managed(), fx.asAdmin)).problems;

  it('is fine when the state file says so, and shows it to an admin', async () => {
    writeState(healthy());
    const status = await getStatus(managed(), fx.asAdmin);
    expect(status.problems).toEqual([]);
    expect(status.backups).toMatchObject({
      managed: true,
      lastFullOk: true,
      lastTestOk: true,
      failing: null,
    });
    expect(Date.parse(status.backups?.reportedAt ?? '')).toBeGreaterThan(Date.now() - 60_000);
  });

  it('names each problem of the state in a sentence, and each goes away once fixed', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ lastFullAt: iso(ago(27 * HOUR)) }, /No full backup has worked in the last 26 hours/],
      [{ lastFullAt: null, lastFullOk: null }, /No full backup has worked yet/],
      [{ failing: 'check_failed', since: iso(ago(HOUR)) }, /The backup cannot be reached/],
      [{ failing: 'wal_behind', since: iso(ago(HOUR)) }, /Changes have waited over 15 minutes/],
      [{ lastTestOk: false }, /The last restore test failed/],
      [{ lastTestAt: iso(ago(10 * DAY)) }, /No restore test has passed in the last 9 days/],
      [{ lastTestAt: null, lastTestOk: null }, /No restore test has passed yet/],
    ];
    for (const [change, sentence] of cases) {
      writeState({ ...healthy(), ...change });
      const found = await problems();
      expect([change, found]).toEqual([change, [expect.stringMatching(sentence)]]);
      for (const one of found) expect(one).toMatch(/^[A-Z].*\.$/);
    }
    writeState(healthy());
    expect(await problems()).toEqual([]);
  });

  it('says a failed restore test once, by its own reason', async () => {
    writeState({
      ...healthy(),
      lastTestOk: false,
      failing: 'test_data_missing',
      since: iso(ago(HOUR)),
    });
    expect(await problems()).toEqual([expect.stringMatching(/^The restored backup lacks data/)]);
  });

  it('asks nothing of a server younger than 26 hours, nor a restore test in its first 9 days', async () => {
    await serverAge(20 * HOUR);
    writeState({
      ...healthy(),
      lastFullAt: null,
      lastFullOk: null,
      lastTestAt: null,
      lastTestOk: null,
    });
    expect(await problems()).toEqual([]);
    await serverAge(8 * DAY);
    writeState({ ...healthy(), lastTestAt: null, lastTestOk: null });
    expect(await problems()).toEqual([]);
  });

  it('is a problem when the state file is missing, older than 2 hours, or broken, and never an error', async () => {
    expect(await problems()).toEqual([expect.stringMatching(/has not reported yet/)]);
    writeState(healthy(), 2 * HOUR - 60_000);
    expect(await problems()).toEqual([]);
    writeState(healthy(), 2 * HOUR + 60_000);
    expect(await problems()).toEqual([expect.stringMatching(/has not reported for over 2 hours/)]);
    for (const broken of ['{"lastFullAt": ', '[]', '{"lastFullAt": 5}', 'null']) {
      writeState(broken);
      expect([broken, await problems()]).toEqual([
        broken,
        [expect.stringMatching(/^Backups cannot be read/)],
      ]);
    }
  });

  it('says that the index search walks lacks something, to nobody how much the whole server holds, and nothing while it lacks nothing', async () => {
    writeState({ ...healthy(), searchIndex: null });
    expect(await problems()).toEqual([]);
    // What onebrain-backup writes. A server may hold several workspaces, and each member reads this.
    const lacks =
      'The search index needs 5.3 GB of free disk for 40,000 vectors, and the database has 4.1 GB.';
    writeState({ ...healthy(), searchIndex: lacks });
    const says = [
      "The search index could not be built or renewed: see the backup service's log on the server.",
    ];
    const status = await getStatus(managed(), fx.asAdmin);
    expect(status).toMatchObject({ ok: false, problems: says, backups: { failing: null } });
    expect((await getStatus(managed(), fx.asA)).problems).toEqual(says);
    expect(JSON.stringify(status)).not.toMatch(/40,000|GB/);
  });

  it('answers a self-hosted state file from before a VM wrote one exactly as it did then', async () => {
    // As onebrain-backup wrote it on a Sunday: it says neither how often it is written nor of tests.
    const before = readFileSync(
      new URL('./fixtures/selfhost-backup.json', import.meta.url),
      'utf8',
    );
    const written = Date.parse('2026-12-20T09:00:00Z');
    const answer = async (later: number) => {
      vi.setSystemTime(written + later);
      const { problems, backups } = await getStatus(managed(), fx.asAdmin);
      return { problems, backups };
    };
    await serverAge(400 * DAY);
    writeFileSync(file(), before);
    utimesSync(file(), new Date(written), new Date(written));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const backups = {
        managed: true,
        reportedAt: '2026-12-20T09:00:00.000Z',
        lastFullAt: '2026-12-20T02:10:00Z',
        lastFullOk: true,
        lastTestAt: '2026-12-20T02:30:00Z',
        lastTestOk: true,
        restoreTests: true,
        failing: null,
        since: null,
      };
      expect(await answer(30_000)).toEqual({ problems: [], backups });
      expect(await answer(3 * HOUR)).toEqual({
        problems: ['The backup service has not reported for over 2 hours: check that it runs.'],
        backups,
      });
      expect((await answer(10 * DAY)).problems).toEqual([
        'The backup service has not reported for over 2 hours: check that it runs.',
        "No full backup has worked in the last 26 hours: see the backup service's log on the server.",
        "No restore test has passed in the last 9 days: see the backup service's log on the server.",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('of a server whose backup runs once a night and is never tested', () => {
    const LOG = 'see journalctl -u onebrain-backup on the server.';
    /** The state the nightly backup writes after a good night. */
    const night = (change: Record<string, unknown> = {}) => ({
      written: 'nightly',
      restoreTests: false,
      lastFullAt: iso(ago(5 * HOUR)),
      lastFullOk: true,
      failing: null,
      since: null,
      searchIndex: null,
      ...change,
    });

    it('is fine the whole day after, and says that no restore test runs', async () => {
      writeState(night({ lastFullAt: iso(ago(26 * HOUR - 60_000)) }), 26 * HOUR - 60_000);
      const { problems, backups } = await getStatus(managed(), fx.asAdmin);
      expect(problems).toEqual([]);
      expect(backups).toMatchObject({ managed: true, restoreTests: false, lastTestAt: null });
    });

    it('is one problem 26 hours after the last good run when the next never started', async () => {
      const late = night({ lastFullAt: iso(ago(26 * HOUR + 60_000)) });
      // Also when the search index wrote its half of the file just now.
      for (const age of [26 * HOUR + 60_000, 0]) {
        writeState(late, age);
        expect(await problems()).toEqual([
          `No full backup has worked in the last 26 hours: ${LOG}`,
        ]);
      }
    });

    it('gives the sentence the script wrote, to a member too, and it goes away after a good run', async () => {
      const failing = `The last nightly backup did not finish: ${LOG}`;
      writeState(night({ lastFullOk: false, failing, since: iso(ago(HOUR)) }));
      const status = await getStatus(managed(), fx.asAdmin);
      expect(status).toMatchObject({ ok: false, problems: [failing], backups: { failing } });
      expect((await getStatus(managed(), fx.asA)).problems).toEqual([failing]);
      writeState(night());
      expect(await problems()).toEqual([]);
    });

    it('gives the sentence the script wrote of the search index', async () => {
      const searchIndex =
        'The search index could not be built or renewed: see journalctl -u onebrain-search-index on the server.';
      writeState(night({ searchIndex }));
      expect(await problems()).toEqual([searchIndex]);
    });

    it('owes no backup in its first 26 hours, when only the search index has written', async () => {
      const none = night({ lastFullAt: null, lastFullOk: null });
      await serverAge(20 * HOUR);
      writeState(none);
      expect(await problems()).toEqual([]);
      await serverAge(27 * HOUR);
      expect(await problems()).toEqual([`No full backup has worked yet: ${LOG}`]);
    });
  });

  it('gives a member the same problems, and none of the state', async () => {
    writeState({ ...healthy(), failing: 'full_failed', since: iso(ago(HOUR)) });
    const member = await getStatus(managed(), fx.asA);
    expect(member.problems).toEqual(await problems());
    expect(member.problems).toHaveLength(1);
    expect(member).not.toHaveProperty('backups');
  });
});

describe('learning', () => {
  it('gives the cost to the nearest cent, and a little as one cent, not nothing', async () => {
    await loop({ cap: 1 });
    let spent = 0;
    for (const [microUsd, costCents, paused] of [
      [0, 0, null],
      [400, 1, null],
      [10_400, 1, 'cap'], // was 2: "$0.02 spent of a cap of $0.01"
      [16_000, 2, 'cap'],
    ] as const) {
      if (microUsd > spent) await spend(microUsd - spent);
      spent = microUsd;
      const { learning } = await getStatus(fx.ctx, fx.asAdmin);
      expect(learning, `${microUsd}`).toMatchObject({ costCents, paused, capCents: 1 });
    }
  });

  it('reports the cap reached to everyone, the cost to an admin only, and stops once the cap is raised', async () => {
    await spend(6_000_000);
    const admin = await getStatus(fx.ctx, fx.asAdmin);
    expect(admin.problems).toEqual([expect.stringMatching(/spending cap is reached/)]);
    expect(admin.learning).toMatchObject({ paused: 'cap', costCents: 600, capCents: 500 });
    expect((await getStatus(fx.ctx, fx.asA)).problems).toEqual(admin.problems);
    await loop({ cap: 1_000 });
    expect((await getStatus(fx.ctx, fx.asAdmin)).problems).toEqual([]);
  });

  it('reports a model down for over an hour, and not before', async () => {
    await loop({ paused: 'endpoint', since: ago(30 * 60_000) });
    const early = await getStatus(fx.ctx, fx.asAdmin);
    expect(early.problems).toEqual([]);
    expect(early.learning).toMatchObject({ paused: 'endpoint', pausedSince: expect.any(String) });
    await loop({ paused: 'endpoint', since: ago(2 * HOUR) });
    expect((await getStatus(fx.ctx, fx.asA)).problems).toEqual([
      expect.stringMatching(/model does not answer/),
    ]);
  });

  it('reports sessions that waited over an hour to be read, with how many and since when to an admin', async () => {
    await session(10 * 60_000, 'queued');
    expect((await getStatus(fx.ctx, fx.asAdmin)).problems).toEqual([]);
    const oldest = await session(2 * HOUR, 'queued');
    await session(3 * HOUR, 'done');
    await session(4 * HOUR, 'submitted'); // at the batch provider: it is being read
    const status = await getStatus(fx.ctx, fx.asAdmin);
    expect(status.problems).toEqual([expect.stringMatching(/waited over an hour to be read/)]);
    expect(status.sessions).toEqual({ waiting: 2, since: expect.any(String) });
    expect(Date.parse(status.sessions?.since ?? '')).toBeLessThan(ago(119 * 60_000).getTime());
    await fx.admin.execute(
      sql`update extractions set state = 'done' where source_item_id = ${oldest}`,
    );
    expect((await getStatus(fx.ctx, fx.asAdmin)).problems).toEqual([]);
  });

  // A session may be somebody's own: that one waits is not another member's to know.
  it("answers an editor the same with and without another person's session that waits, however learning stands", async () => {
    const stands = [
      {}, // the worker is what to look at
      { failed: ago(40 * 60_000) }, // between two tries of a batch
      { paused: 'endpoint', since: ago(30 * 60_000), failed: ago(30 * 60_000) },
    ] as const;
    const answers = async (caller: Caller) => {
      const all = [];
      for (const how of stands) {
        await loop(how);
        all.push(await getStatus(fx.ctx, caller));
      }
      return all;
    };
    const without = await answers(fx.asB);
    expect(without.map(({ ok, problems }) => [ok, problems])).toEqual(stands.map(() => [true, []]));
    const id = await session(5 * HOUR, 'queued');
    await fx.admin.execute(sql`update source_items set folder_node_id = null,
      owner_principal_id = ${fx.a} where id = ${id}`);
    expect(await answers(fx.asB)).toEqual(without);
    expect((await answers(fx.asAdmin)).map(({ problems }) => problems.length)).toEqual([1, 1, 1]);
  });

  it('names the model, not the worker, while sessions wait over an hour and it failed within the hour', async () => {
    const problems = async () => (await getStatus(fx.ctx, fx.asAdmin)).problems;
    const model = [expect.stringMatching(/model does not answer/)];
    await session(5 * HOUR, 'queued');
    await loop({ paused: 'endpoint', since: ago(30 * 60_000), failed: ago(30 * 60_000) });
    expect(await problems()).toEqual(model);
    await loop({ failed: ago(40 * 60_000) }); // the tick lifted the pause, for the next try
    expect(await problems()).toEqual(model);
    await loop({ failed: ago(2 * HOUR) }); // no try since: the worker is what to look at
    expect(await problems()).toEqual([expect.stringMatching(/check that the worker runs/)]);
  });

  it('counts the wait of an old session from when it was queued, and a long one once', async () => {
    const id = await fx.addSource('an old session', { ageMinutes: (40 * DAY) / 60_000 });
    expect(await queueOldSources(fx.deps, await fx.state(), ago(60 * DAY))).toBe(1);
    const queued = await getStatus(fx.ctx, fx.asAdmin);
    expect(queued.problems).toEqual([]);
    expect(Date.parse(queued.sessions?.since ?? '')).toBeGreaterThan(ago(60_000).getTime());
    // Its further windows are rows of their own, made later.
    await fx.admin.execute(sql`insert into extractions (workspace_id, source_item_id, ordinal, state)
      values (${fx.kenso}, ${id}, 1, 'queued')`);
    await fx.admin.execute(sql`update extractions set created_at = now() - interval '2 hours'
      where source_item_id = ${id} and ordinal = 0`);
    const later = await getStatus(fx.ctx, fx.asAdmin);
    expect(later.sessions?.waiting).toBe(1);
    expect(later.problems).toEqual([expect.stringMatching(/waited over an hour to be read/)]);
  });

  it('counts a session no extraction row was made for, as when the worker is down', async () => {
    await session(90 * 60_000, null);
    expect((await getStatus(fx.ctx, fx.asAdmin)).sessions).toMatchObject({ waiting: 0 });
    // It came after the switch-on.
    await fx.admin.execute(
      sql`update loop_settings set enabled_at = now() - interval '1 day' where workspace_id = ${fx.kenso}`,
    );
    const status = await getStatus(fx.ctx, fx.asAdmin);
    expect(status.sessions).toMatchObject({ waiting: 1 });
    expect(status.problems).toEqual([expect.stringMatching(/waited over an hour to be read/)]);
  });

  it('says only why learning is paused, not that sessions wait for it', async () => {
    await session(2 * HOUR, 'queued');
    await loop({ paused: 'endpoint', since: ago(2 * HOUR) });
    expect((await getStatus(fx.ctx, fx.asAdmin)).problems).toEqual([
      expect.stringMatching(/model does not answer/),
    ]);
  });

  it('lists the backup first, then the cap, each problem once', async () => {
    writeState({ ...healthy(), failing: 'full_failed', since: iso(ago(HOUR)) });
    await spend(6_000_000);
    const { problems, ok } = await getStatus(managed(), fx.asAdmin);
    expect(ok).toBe(false);
    expect(problems).toEqual([
      expect.stringMatching(/^The last full backup failed/),
      expect.stringMatching(/spending cap is reached/),
    ]);
  });
});

describe('an outage in batch mode, through the real tick and batch job', () => {
  let batch: Awaited<ReturnType<typeof loopFixture>>;
  beforeAll(async () => {
    batch = await loopFixture({ mode: 'batch' });
  });
  afterAll(() => batch?.close());

  /** As if everything the loop wrote had happened `minutes` earlier. */
  const pass = async (minutes: number) => {
    const back = sql`make_interval(mins => ${minutes})`;
    await batch.admin.execute(sql`update loop_settings set updated_at = updated_at - ${back},
      endpoint_failed_at = endpoint_failed_at - ${back}, enabled_at = enabled_at - ${back}`);
    await batch.admin.execute(sql`update source_items set created_at = created_at - ${back}`);
    await batch.admin.execute(sql`update extractions
      set created_at = created_at - ${back}, updated_at = updated_at - ${back}`);
    await batch.admin.execute(sql`update loop_batches set submitted_at = submitted_at - ${back}`);
  };

  // A server that reads all day has a batch at the provider when the outage starts: then the poll
  // fails first, and the session that waits is never tried.
  it.each(['nothing', 'a batch'])(
    'names the model at every look once a session waited an hour, with %s in flight',
    async (inFlight) => {
      for (const table of ['extractions', 'loop_batches', 'source_items']) {
        await batch.admin.execute(sql.raw(`delete from ${table}`));
      }
      await batch.admin.execute(sql`update loop_settings set paused_reason = null,
        endpoint_failed_at = null, updated_at = now(), enabled_at = now() - interval '1 minute'`);
      reportOutcome('fake', batch.kenso, true); // forgets the other case's failures
      batch.clock.now = new Date();
      const down = async () => {
        throw new EndpointTrouble('timeout');
      };
      const deps: LoopDeps = {
        ...batch.deps,
        provider: () => ({ ...batch.provider, submitBatch: down, batchResults: down }),
      };
      const tick = async () => queueExtractions(deps, await batch.state());
      if (inFlight === 'a batch') {
        await batch.addSource('user: read before the outage');
        await queueExtractions(batch.deps, await batch.state());
        expect((await runBatches(batch.deps)).submitted).toBe(1);
      }
      await batch.addSource('user: waits');
      const looks: string[][] = [];
      let lifted = 0;
      // Six hours: the tick each 5 minutes, the batch job each 10, and a look between the two, where
      // the tick has just lifted the pause and nothing has tried again yet.
      for (let minute = 0; minute <= 360; minute += 5) {
        batch.clock.now = new Date(Date.now() + minute * 60_000); // an endpoint rests 10 minutes
        await tick();
        if (minute > 60) {
          const status = await getStatus(batch.ctx, batch.asAdmin);
          looks.push(status.problems);
          if (status.learning?.paused === null) lifted += 1;
        }
        if (minute % 10 === 5) await runBatches(deps);
        await pass(5);
      }
      expect(looks).toHaveLength(60);
      expect(lifted).toBeGreaterThanOrEqual(8);
      expect(new Set(looks.flat())).toEqual(
        new Set([expect.stringMatching(/^Learning has waited over an hour: its model does not/)]),
      );
      expect(looks.filter((problems) => problems.length !== 1)).toEqual([]);
    },
  );
});
