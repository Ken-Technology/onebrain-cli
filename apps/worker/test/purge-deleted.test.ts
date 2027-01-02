// Hardening 23: the purge-deleted job handler. What it purges is tested in
// packages/domain/test/lifecycle-purge.test.ts and apps/api/test/acceptance/69-purge-deleted.test.ts,
// which old usage events it deletes in packages/domain/test/usage/rollup.test.ts, and what it deletes of
// agent messages (DEV-33775) in packages/domain/test/messages/expire.test.ts.
import { randomUUID } from 'node:crypto';
import { log, QUEUES } from '@onebrain/core';
import { createTestDatabase } from '@onebrain/db/testing';
import { expireMessages, pruneUsage, purgeAgentFiles, purgeDeleted } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.purgeDeleted];

vi.mock('@onebrain/domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@onebrain/domain')>()),
  purgeDeleted: vi.fn(),
  pruneUsage: vi.fn(),
  purgeAgentFiles: vi.fn(),
  expireMessages: vi.fn(),
}));

const PURGED = { workspaces: 1, failed: 0, nodes: 4, fileVersions: 3, memories: 2, sources: 1 };
const PRUNED = { workspaces: 1, failed: 0, events: 7_000 };
const EXPIRED = { outcome: 'done' as const, workspaces: 2, messages: 1_200, failed: 0 };
const PRUNED_LINE = { level: 'info', message: 'Old usage events deleted', ...PRUNED };
const FILES_LINE = { level: 'info', message: 'Files of ended agents deleted', files: 7 };
const EXPIRED_LINE = { level: 'info', message: 'Old message texts deleted', ...EXPIRED };
let lines: Record<string, unknown>[];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line) => {
    const { time: _, ...rest } = JSON.parse(line);
    lines.push(rest);
  });
  vi.mocked(purgeDeleted).mockResolvedValue(PURGED);
  vi.mocked(pruneUsage).mockResolvedValue(PRUNED);
  vi.mocked(purgeAgentFiles).mockResolvedValue({ files: 7 });
  vi.mocked(expireMessages).mockResolvedValue(EXPIRED);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('refuses any payload but the empty one the daily schedule sends, before it reads anything', async () => {
  await expect(handle(stubDeps(), null)).rejects.toThrow(/expected object/i);
  await expect(handle(stubDeps(), { workspaceId: 'x' })).rejects.toThrow(/unrecognized key/i);
  expect(purgeDeleted).not.toHaveBeenCalled();
  expect(pruneUsage).not.toHaveBeenCalled();
  expect(purgeAgentFiles).not.toHaveBeenCalled();
  expect(expireMessages).not.toHaveBeenCalled();
});

it('purges what was deleted, then the old usage events, then the old messages, and logs the counts of each', async () => {
  const deps = stubDeps();
  const { signal } = new AbortController();
  await handle(deps, {}, signal);
  expect(purgeDeleted).toHaveBeenCalledExactlyOnceWith(deps);
  expect(pruneUsage).toHaveBeenCalledExactlyOnceWith(deps);
  expect(purgeAgentFiles).toHaveBeenCalledExactlyOnceWith(deps, { signal });
  expect(expireMessages).toHaveBeenCalledExactlyOnceWith(deps, { signal });
  expect(lines).toEqual([
    { level: 'info', message: 'Deleted nodes purged', ...PURGED },
    PRUNED_LINE,
    FILES_LINE,
    EXPIRED_LINE,
  ]);
});

it('deletes the old usage events and messages also when the purge threw, and then fails, so the queue tries again', async () => {
  vi.mocked(purgeDeleted).mockRejectedValue(new Error('the database went away'));
  await expect(handle(stubDeps(), {})).rejects.toThrow('the database went away');
  expect(lines).toEqual([PRUNED_LINE, FILES_LINE, EXPIRED_LINE]);
});

it('deletes the old messages also when the usage events threw, and then fails', async () => {
  vi.mocked(pruneUsage).mockRejectedValue(new Error('no list of workspaces'));
  await expect(handle(stubDeps(), {})).rejects.toThrow('no list of workspaces');
  expect(lines).toEqual([
    { level: 'info', message: 'Deleted nodes purged', ...PURGED },
    FILES_LINE,
    EXPIRED_LINE,
  ]);
});

it('deletes the old messages also when the files of ended agents threw, and then fails', async () => {
  vi.mocked(purgeAgentFiles).mockRejectedValue(new Error('no files'));
  await expect(handle(stubDeps(), {})).rejects.toThrow('no files');
  expect(lines.at(-1)).toEqual(EXPIRED_LINE);
});

it('purges deleted nodes and old usage events, also where one workspace fails', async () => {
  // The real four, in one run.
  const domain = await vi.importActual<typeof import('@onebrain/domain')>('@onebrain/domain');
  vi.mocked(purgeDeleted).mockImplementation(domain.purgeDeleted);
  vi.mocked(pruneUsage).mockImplementation(domain.pruneUsage);
  vi.mocked(purgeAgentFiles).mockImplementation(domain.purgeAgentFiles);
  vi.mocked(expireMessages).mockImplementation(domain.expireMessages);
  const database = await createTestDatabase();
  const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
  try {
    const admin = database.connect('admin');
    const [org] = await admin.execute<{ id: string }>(
      sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
    );
    const [owner] = await admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email)
      values ('user', 'a@test', 'a@test') returning id`);
    // Each workspace: a file deleted 31 days ago, and a counted usage event 91 days old.
    const workspaces: string[] = [];
    for (const slug of ['one', 'two', 'three']) {
      const [ws] = await admin.execute<{ id: string }>(sql`
        insert into workspaces (organization_id, name, slug)
        values (${org?.id}, ${slug}, ${slug}) returning id`);
      const id = ws?.id as string;
      workspaces.push(id);
      await admin.execute(sql`
        insert into nodes (workspace_id, kind, name, path, owner_principal_id, deleted_at)
        values (${id}, 'file', 'old.md', 'old.md', ${owner?.id}, now() - interval '31 days')`);
      await admin.execute(sql`
        insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at, rolled_at)
        values (${id}, 'memory', ${randomUUID()}, ${randomUUID()}, 'shown',
                now() - interval '91 days', now())`);
    }
    const failing = workspaces.sort()[1] as string; // in the middle of the job's order
    await admin.execute(
      sql.raw(`
      create function refuse_delete() returns trigger language plpgsql as $$
      begin
        if old.workspace_id = '${failing}' then raise exception 'no'; end if;
        return old;
      end $$;
      create trigger refuse_delete before delete on usage_events
        for each row execute function refuse_delete()`),
    );
    const counts = async () => {
      const [row] = await admin.execute<{ nodes: number; events: number }>(sql`
        select (select count(*)::int from nodes where deleted_at is not null) as nodes,
               (select count(*)::int from usage_events) as events`);
      return { ...row };
    };
    const deps = { ...stubDeps(), db: database.connect('worker') };
    await handle(deps, {});
    expect(await counts()).toEqual({ nodes: 0, events: 1 });
    expect(logged).toHaveBeenCalledTimes(1);
    // The next run takes what failed, and one after it finds nothing.
    await admin.execute(sql`drop trigger refuse_delete on usage_events`);
    await handle(deps, {});
    await handle(deps, {});
    expect(await counts()).toEqual({ nodes: 0, events: 0 });
    expect(logged).toHaveBeenCalledTimes(1);
  } finally {
    logged.mockRestore();
    await database.drop();
  }
});
