// sql/324-stier-captured-by.sql (S-tier task 220, DEV-20542): on the deploy that first makes the
// memory count triggers, a shared session stored before source_items.captured_by gets whom it was
// captured for from its source.create events, while the loop may still read its outcomes, and a
// shared session or upload two people posted before DEV-20542 loses the first poster it kept: it
// is nobody's own. A later run reads nothing.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Sql;
let a: Caller;
let agent = ''; // an agent a@test owns
let other = ''; // another person
let folder = '';

const file = readFileSync(new URL('../sql/324-stier-captured-by.sql', import.meta.url), 'utf8');

/**
 * Runs the file as migrate.ts runs every file. `first`: as the deploy that first makes the memory
 * count triggers (345-memory-counts.sql), on a database that has none yet: the test's database has
 * them, so the run hides the one the file reads and puts it back.
 */
const run = (first: boolean) =>
  admin.begin(async (tx) => {
    await tx.unsafe('set local role onebrain_owner');
    if (first) {
      await tx.unsafe('alter trigger memories_count_insert on memories rename to not_made_yet');
    }
    await tx.unsafe(file);
    if (first) {
      await tx.unsafe('alter trigger not_made_yet on memories rename to memories_count_insert');
    }
  });

beforeAll(async () => {
  database = await createTestDatabase();
  const db = database.connect('admin');
  admin = db.$client;
  a = await seed(db, 'a');
  const id = async (rows: Promise<{ id: string }[]>) => (await rows)[0]?.id as string;
  agent = await id(admin`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${a.workspaceId}, 'user', ${a.principalId}) returning id`);
  other = await id(admin`
    insert into principals (kind, display_name, email) values ('user', 'b', 'b@test') returning id`);
  folder = await id(admin`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                       access, write_policy)
    values (${a.workspaceId}, 'folder', 'captures', 'captures', '{}', ${a.principalId},
            'workspace', 'open', 'inherit')
    returning id`);
}, 60_000);
afterAll(() => database?.drop());

/**
 * A source as a capture stored it, with `capturedBy` as create.ts left it, and the source.create
 * events naming it, oldest first.
 */
async function source(opts: {
  kind?: string;
  shared?: boolean;
  read?: boolean;
  capturedBy?: string;
  events: { actor: string; onBehalfOf?: string }[];
}): Promise<string> {
  const shared = opts.shared ?? true;
  const [row] = await admin<{ id: string }[]>`
    insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id, content_enc,
                              content_hash, outcomes_at, captured_by)
    values (${a.workspaceId}, ${opts.kind ?? 'session'}, ${shared ? folder : null},
            ${shared ? null : a.principalId}, '\\x00', ${randomUUID()},
            case when ${opts.read === true} then now() end, ${opts.capturedBy ?? null})
    returning id`;
  for (const event of opts.events) {
    await admin`
      insert into audit_events (workspace_id, actor_principal_id, on_behalf_of, action,
                                resource_kind, resource_id, request_id)
      values (${a.workspaceId}, ${event.actor}, ${event.onBehalfOf ?? null}, 'source.create',
              'source', ${row?.id as string}, 'test')`;
  }
  return row?.id as string;
}

const capturedBy = async (ids: Record<string, string>) => {
  const found = await admin<{ id: string; captured_by: string | null }[]>`
    select id, captured_by from source_items where workspace_id = ${a.workspaceId}`;
  const of = (id: string) => found.find((row) => row.id === id)?.captured_by;
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, of(id)]));
};

describe('on the deploy that first makes the count triggers', () => {
  it('names the one person who posted each shared session still to read, and nobody for a source two people posted', async () => {
    const byA = { actor: a.principalId };
    const byB = { actor: other };
    const rows = {
      // Stored before task 220, with no captured_by.
      byPerson: await source({ events: [byA] }),
      byTheirAgent: await source({ events: [{ actor: agent, onBehalfOf: a.principalId }] }),
      // A duplicate's event comes after the one that stored the row: the same person's again (here
      // by their agent) keeps it theirs, another person's makes it nobody's.
      sentAgain: await source({
        events: [byA, { actor: agent, onBehalfOf: a.principalId }],
      }),
      sentByAnother: await source({ events: [byA, byB] }),
      outcomesRead: await source({ read: true, events: [byA] }),
      private: await source({ shared: false, events: [byA] }),
      upload: await source({ kind: 'upload', events: [byA] }),
      noEvent: await source({ events: [] }),
      // Posted by two people before DEV-20542: create.ts kept the first poster's.
      sessionByTwo: await source({ capturedBy: a.principalId, events: [byA, byB] }),
      sessionByTwoRead: await source({ read: true, capturedBy: a.principalId, events: [byA, byB] }),
      uploadByTwo: await source({ kind: 'upload', capturedBy: a.principalId, events: [byA, byB] }),
      // Posted by one person, or by them and their own agent: theirs, as before.
      uploadByOne: await source({ kind: 'upload', capturedBy: a.principalId, events: [byA, byA] }),
      sessionByOne: await source({
        capturedBy: a.principalId,
        events: [byA, { actor: agent, onBehalfOf: a.principalId }],
      }),
    };
    // Safe to run again: a second such run changes nothing.
    for (let time = 0; time < 2; time += 1) await run(true);
    expect(await capturedBy(rows)).toEqual({
      byPerson: a.principalId,
      byTheirAgent: a.principalId,
      sentAgain: a.principalId,
      sentByAnother: null,
      outcomesRead: null,
      private: null,
      upload: null,
      noEvent: null,
      sessionByTwo: null,
      sessionByTwoRead: null,
      uploadByTwo: null,
      uploadByOne: a.principalId,
      sessionByOne: a.principalId,
    });
  });
});

describe('a later run', () => {
  it('reads nothing: it neither names nor clears anyone', async () => {
    const rows = {
      stillByTwo: await source({
        capturedBy: a.principalId,
        events: [{ actor: a.principalId }, { actor: other }],
      }),
      stillNone: await source({ events: [{ actor: a.principalId }] }),
    };
    await run(false);
    expect(await capturedBy(rows)).toEqual({ stillByTwo: a.principalId, stillNone: null });
  });
});
