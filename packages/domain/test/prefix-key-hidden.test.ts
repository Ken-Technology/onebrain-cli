// Hardening task 15 (AMEM-106, the leak pack's assertion 1). A key limited to a path prefix asks
// for an item outside its prefix that the person it acts for can read. By id or by skill name it
// gets exactly what a missing item gets: 404, the same body. For POST sources with a folder the
// prefix is checked on the typed path before any lookup: the same 403 whether the folder is there
// or not. A key inside its prefix and a person see no change.

import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../src/files/put.ts';
import { getImprovement } from '../src/improvements/get.ts';
import { forget } from '../src/memories/forget.ts';
import { getMemory } from '../src/memories/get.ts';
import { remember } from '../src/memories/remember.ts';
import { exportSkill } from '../src/skills/export.ts';
import { getSkill } from '../src/skills/get.ts';
import { createSource } from '../src/sources/create.ts';
import type { Ctx } from '../src/types.ts';
import { storeProposal } from './improvements/fixture.ts';
import { type Fixture, setup } from './memories/fixture.ts';
import { skillMd } from './skills/fixture.ts';

const MEMORY = 'Acme renews in April';
let fx: Fixture;
// Two keys of a-claude, which acts as a@test. a@test reads everything below. The first key is
// limited to notes, so all of it is outside its prefix; the second to clients, so the shared
// items are inside it.
let outside: Caller;
let inside: Caller;
const ids = { shared: '', mine: '', proposal: '' };

beforeAll(async () => {
  fx = await setup();
  // Nothing here runs a job.
  fx.ctx.queue = {
    send: async () => 'job-id',
    insert: async () => null,
  } as unknown as Ctx['queue'];
  outside = { ...fx.asAgent, pathPrefix: 'notes' };
  inside = { ...fx.asAgent, pathPrefix: 'clients' };
  const write = (caller: Caller, path: string, body: string, baseVersion: number) =>
    putFile(fx.ctx, caller, { path, body, baseVersion });
  await write(fx.asA, 'clients/acme/plan.md', 'plan one', 0);
  await write(fx.asA, 'clients/acme/acme-playbook/SKILL.md', skillMd('acme-playbook'), 0);
  ids.shared = (await remember(fx.ctx, fx.asA, { text: MEMORY, folder: 'clients/acme' })).memory.id;
  ids.mine = (await remember(fx.ctx, fx.asA, { text: 'My own note' })).memory.id;
  // A proposal a-claude's write in a review folder made, before such a write was refused.
  await fx.admin.execute(sql`update nodes set write_policy = 'review' where path = 'clients'`);
  const proposed = await storeProposal(fx.ctx, fx.asAgent, {
    path: 'clients/acme/plan.md',
    body: 'plan two',
    baseVersion: 1,
  });
  ids.proposal = proposed.improvement.id;
}, 60_000);
afterAll(() => fx?.close());

type Refusal = { code: string; message: string; extra: Record<string, unknown> };
/**
 * How the call failed, as the API answers it ({ code, message, ...extra }), with the value the
 * caller typed replaced by one fixed word: what the leak pack compares.
 */
const refusal = async (promise: Promise<unknown>, typed: string): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return JSON.parse(JSON.stringify({ code, message, extra }).replaceAll(typed, '<typed>'));
  }
  throw new Error('Expected the call to fail');
};

describe('a key limited to a path prefix, asking for an item outside it', () => {
  it('GET memories/{id}: a shared and a private memory answer as a missing one', async () => {
    const missing = randomUUID();
    const expected = await refusal(getMemory(fx.ctx, outside, { id: missing }), missing);
    expect(expected.code).toBe('not_found');
    for (const id of [ids.shared, ids.mine]) {
      expect(await refusal(getMemory(fx.ctx, outside, { id }), id)).toEqual(expected);
    }
  });

  it('POST memories/{id}/forget: answers as for a missing memory and retires nothing', async () => {
    const ask = (id: string) => forget(fx.ctx, outside, { id, reason: 'A probe.' });
    const missing = randomUUID();
    const expected = await refusal(ask(missing), missing);
    expect(expected.code).toBe('not_found');
    for (const id of [ids.shared, ids.mine]) {
      expect(await refusal(ask(id), id)).toEqual(expected);
    }
    const rows = await fx.admin.execute<{ status: string }>(
      sql`select status from memories where id in (${ids.shared}, ${ids.mine})`,
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.status)).not.toContain('retired');
  });

  it('GET improvements/{id}: answers as a missing improvement', async () => {
    const missing = randomUUID();
    const expected = await refusal(getImprovement(fx.ctx, outside, { id: missing }), missing);
    expect(expected.code).toBe('not_found');
    expect(
      await refusal(getImprovement(fx.ctx, outside, { id: ids.proposal }), ids.proposal),
    ).toEqual(expected);
  });

  it('GET skills/{name} and its export: answer as a missing skill', async () => {
    for (const load of [getSkill, exportSkill]) {
      const expected = await refusal(
        load(fx.ctx, outside, { name: 'acme-nothing' }),
        'acme-nothing',
      );
      expect(expected.code).toBe('not_found');
      expect(
        await refusal(load(fx.ctx, outside, { name: 'acme-playbook' }), 'acme-playbook'),
      ).toEqual(expected);
    }
  });

  it('POST sources with a folder: the same 403 whether the folder exists or not, and nothing stored', async () => {
    const sessions = async () =>
      (await fx.admin.execute(sql`select 1 from source_items where kind = 'session'`)).length;
    const before = await sessions();
    const ask = (folder: string) =>
      createSource(fx.ctx, outside, { kind: 'session', folder, content: 'user: a probe.' });
    const expected = {
      code: 'insufficient_scope',
      message: 'This key is limited to notes',
      extra: { access: { need: { kind: 'path_prefix', prefix: 'notes' } } },
    };
    expect(await refusal(ask('clients/nothing'), 'clients/nothing')).toEqual(expected);
    expect(await refusal(ask('clients/acme'), 'clients/acme')).toEqual(expected);
    expect(await sessions()).toBe(before);
  });
});

describe('a key inside its prefix, and a person: no change', () => {
  it('read the memory, the proposal and the skill, and post a session into the folder', async () => {
    for (const caller of [inside, fx.asA]) {
      expect((await getMemory(fx.ctx, caller, { id: ids.shared })).text).toBe(MEMORY);
      expect((await getImprovement(fx.ctx, caller, { id: ids.proposal })).newBody).toBe('plan two');
      expect((await getSkill(fx.ctx, caller, { name: 'acme-playbook' })).path).toBe(
        'clients/acme/acme-playbook',
      );
      expect((await exportSkill(fx.ctx, caller, { name: 'acme-playbook' })).filename).toBe(
        'acme-playbook.zip',
      );
      const source = await createSource(fx.ctx, caller, {
        kind: 'session',
        folder: 'clients/acme',
        content: `user: a note from ${caller.kind}`,
      });
      expect(source.folder).toBe('clients/acme');
    }
  });

  it('a key inside its prefix still gets 404 for a missing memory, and forgets one inside it', async () => {
    const missing = randomUUID();
    expect((await refusal(getMemory(fx.ctx, inside, { id: missing }), missing)).code).toBe(
      'not_found',
    );
    const { memory } = await forget(fx.ctx, inside, { id: ids.shared, reason: 'Moved to May' });
    expect(memory.status).toBe('retired');
  });
});
