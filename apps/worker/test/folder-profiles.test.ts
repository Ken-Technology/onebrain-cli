// DEV-20545: the folder-profiles job as the worker runs it: it has a handler, a queue that keeps
// one waiting run per workspace and a strict payload, embeds a map's folder descriptions with the
// worker's own embedder, and records a tuning that leaves similarity off on an empty workspace.
import { randomUUID } from 'node:crypto';
import { folderProfilesKey, loadEnv, QUEUE_POLICIES, QUEUES } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import type { WorkerDeps } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';

const handle = jobs[QUEUES.folderProfiles];

let database: TestDatabase;
let admin: Db;
let deps: WorkerDeps;
let workspaceId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  deps = {
    db: database.connect('worker'),
    keys: {} as WorkerDeps['keys'],
    env: loadEnv({ EMBEDDINGS: 'fake' }),
  };
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const [ws] = await admin.execute<{ id: string }>(
    sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`,
  );
  workspaceId = ws?.id as string;
  const [person] = await admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email) values ('user', 'a@test', 'a@test') returning id`,
  );
  const folder = async (path: string) =>
    (
      await admin.execute<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           visibility, access, write_policy)
        values (${workspaceId}, null, 'folder', ${path}, ${path}, '{}'::uuid[], ${person?.id},
                'workspace', 'open', 'inherit') returning id`)
    )[0]?.id as string;
  const landing = await folder('inbox');
  await admin.execute(sql`
    insert into folder_maps (workspace_id, landing_node_id, updated_by, tune_reason)
    values (${workspaceId}, ${landing}, ${person?.id}, 'not_tuned')`);
  await admin.execute(sql`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref, state)
    values (${workspaceId}, '\\x00', 'test', 'active')`);
}, 120_000);
afterAll(() => database?.drop());

describe('the folder-profiles job', () => {
  it('is wired as a queue of its own that keeps one waiting run per workspace', () => {
    expect(jobs[QUEUES.folderProfiles]).toBe(handle);
    expect(QUEUE_POLICIES[QUEUES.folderProfiles]).toBe('short');
    expect(folderProfilesKey({ workspaceId })).toBe(workspaceId);
    expect(folderProfilesKey({})).toBe('all');
  });

  it('refuses a payload that names anything but a workspace', async () => {
    await expect(handle(deps, { workspaceId, text: 'x' })).rejects.toThrow();
    await expect(handle(deps, { workspaceId: 'not-an-id' })).rejects.toThrow();
  });

  it('records a tuning that leaves similarity off on a map with no filed memories', async () => {
    await handle(deps, {});
    const [map] = await admin.execute<{
      floor: number | null;
      tune_reason: string;
      tune_sample: number;
      tuned_model_id: string;
      profiles_at: Date | null;
    }>(sql`
      select floor, tune_reason, tune_sample, tuned_model_id, profiles_at
        from folder_maps where workspace_id = ${workspaceId}`);
    expect(map).toMatchObject({ floor: null, tune_reason: 'sample_too_small', tune_sample: 0 });
    expect(map?.tuned_model_id).toBeTruthy();
    expect(map?.profiles_at).not.toBeNull();
  });

  it('does nothing for a workspace that has no map, or that is not there', async () => {
    await handle(deps, { workspaceId: randomUUID() });
    const rows = await admin.execute(sql`select 1 from folder_profiles`);
    expect(rows).toHaveLength(0);
  });

  it('stops between workspaces when its signal is aborted', async () => {
    await admin.execute(
      sql`update folder_maps set profiles_at = null where workspace_id = ${workspaceId}`,
    );
    const aborted = new AbortController();
    aborted.abort();
    await handle(deps, {}, aborted.signal);
    const [map] = await admin.execute<{ profiles_at: Date | null }>(
      sql`select profiles_at from folder_maps where workspace_id = ${workspaceId}`,
    );
    expect(map?.profiles_at).toBeNull();
  });
});
