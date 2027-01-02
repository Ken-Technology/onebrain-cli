// What a loop change wrote from a memory that is forgotten since comes back into the file through a
// person's restore of an old version, never through an agent's, nor a person's own over MCP. Nothing
// marks a forgotten memory's row as handled any more (memory_targets.fixed_at, DEV-32643), so the
// check may not ask for that (restore_reopens_fixes, packages/db/sql/312-stier-restore-reopens-fixes.sql).
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { forget } from '../../src/memories/forget.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addFile, addMemory } from '../loop/propose-helpers.ts';
import { storeLoopChange } from '../loop/stored-change.ts';

const BEFORE = '# Acme\n\nRenewal is in March.\n\nAcme pays by invoice.\n';
const CLAIM = '# Acme\n\nRenewal is in April.\n\nAcme pays by invoice.\n';
const WITHOUT = '# Acme\n\nAcme pays by invoice.\n';

let fx: LoopFixture;
let agent: Caller; // an agent of a@test
let path: string;
let memories: [string, string]; // what the change at version 2 cites
let serial = 0;

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  await fx.sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`;
  const [made] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  agent = testCaller({
    principalId: made?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
}, 60_000);
afterAll(() => fx?.close());

/** Version 1 by a person, the loop's claim in version 2, and version 3, where a person took it out. */
beforeEach(async () => {
  path = `clients/acme/renewal-${++serial}.md`;
  await addFile(fx, path, BEFORE);
  memories = [
    await addMemory(fx, `Acme renews in April (${serial}).`),
    await addMemory(fx, `The Acme renewal moved to April (${serial}).`),
  ];
  const edit = { find: 'Renewal is in March.', with: 'Renewal is in April.' };
  await storeLoopChange(fx.deps, fx.kenso, { path, ...edit, memoryIds: memories, applied: true });
  await takeOut(2);
});

const file = async () => {
  const { version, body } = await getFile(fx.ctx, fx.asA, { path });
  return { version, body };
};
/** A person takes the claim out of `version`, the current one. */
const takeOut = (version: number) =>
  putFile(fx.ctx, fx.asA, { path, body: WITHOUT, baseVersion: version });
const forgotten = () => forget(fx.ctx, fx.asA, { id: memories[0], reason: 'Acme stayed in March' });

/** An agent, and a person through MCP, are refused `version` with 409 outdated, and nothing is written. */
async function refused(version: number): Promise<void> {
  const before = await file();
  for (const caller of [agent, { ...fx.asA, via: 'mcp' } as Caller]) {
    await expect(
      restoreFile(fx.ctx, caller, { path, version }),
      `${caller.displayName} ${caller.via}`,
    ).rejects.toMatchObject({ code: 'outdated', extra: { path } });
  }
  expect(await file()).toEqual(before);
}

it("refuses an agent the version that holds a forgotten memory's claim, before and after a person restored it", async () => {
  await forgotten();
  await refused(2);

  expect(await restoreFile(fx.ctx, fx.asA, { path, version: 2 })).toMatchObject({
    version: 4,
    body: CLAIM,
  });
  await refused(2);

  await takeOut(4);
  await refused(2);
  await refused(4); // the version the person's restore wrote holds it too
  expect(await file()).toEqual({ version: 5, body: WITHOUT });
});

it('lets an agent restore a version from before the claim, and one whose memories all stand', async () => {
  expect(await restoreFile(fx.ctx, agent, { path, version: 2 })).toMatchObject({
    version: 4,
    body: CLAIM,
  });
  await forgotten();
  expect(await restoreFile(fx.ctx, agent, { path, version: 1 })).toMatchObject({
    version: 5,
    body: BEFORE,
  });
});

it('refuses it also when a later change cites the same memory: every change up to that version counts', async () => {
  // The memory has one row for the file (memory_targets), which goes with the newest change.
  const edit = { find: 'Acme pays by invoice.', with: 'Acme pays by card.' };
  await storeLoopChange(fx.deps, fx.kenso, {
    path,
    ...edit,
    memoryIds: [memories[0]],
    applied: true,
  });
  await forgotten();
  await refused(2);
  await refused(4);
  expect(await restoreFile(fx.ctx, agent, { path, version: 1 })).toMatchObject({ body: BEFORE });
});

it('refuses it also when a person accepted the change: only its version names that one', async () => {
  // The loop's own apply sets applied_version, an accept does not (improvements/version.ts).
  await putFile(fx.ctx, fx.asA, { path, body: BEFORE, baseVersion: 3 });
  const accepted = await addMemory(fx, `Acme now renews in April (${serial}).`);
  const edit = { find: 'Renewal is in March.', with: 'Renewal is in April.' };
  const id = await storeLoopChange(fx.deps, fx.kenso, { path, ...edit, memoryIds: [accepted] });
  await fx.sql`update improvements set status = 'pending', deferred_reason = null where id = ${id}`;
  const { file: written } = await acceptImprovement(fx.ctx, fx.asA, { id });
  expect(written).toMatchObject({ version: 5, body: CLAIM });
  const [row] = await fx.sql`select applied_version from improvements where id = ${id}`;
  expect(row?.applied_version).toBeNull();
  await takeOut(5);
  await forget(fx.ctx, fx.asA, { id: accepted, reason: 'Acme stayed in March' });
  await refused(5);
  // Version 4 is from before the accept, and the memories of the change at version 2 all stand.
  expect(await restoreFile(fx.ctx, agent, { path, version: 4 })).toMatchObject({ body: BEFORE });
});

it("refuses an agent the claim of a memory that is untrusted now, or out of the readers' reach", async () => {
  await fx.sql`update memories set source_tier = 6 where id = ${memories[0]}`;
  await refused(2);
  await fx.sql`update memories set source_tier = 3 where id = ${memories[0]}`;
  await fx.sql`update memories set folder_node_id = null, owner_principal_id = ${fx.a}
                where id = ${memories[0]}`;
  await refused(2);
});
