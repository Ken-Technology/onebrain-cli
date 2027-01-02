// DEV-32642: a write that waited for a person's yes is refused. Before, putFile stored it in
// improvements. Taking only that code away would have let the write straight in, so each of its
// branches answers forbidden now, and what was allowed without a proposal stays as it was.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { publishSkill } from '../../src/skills/publish.ts';
import { type Fixture, setup } from '../improvements/fixture.ts';

const REFUSED = {
  code: 'forbidden',
  message: 'This folder takes changes from people only. Save it as a memory instead.',
};
const LARGE_IMPORT = 'This would delete most of the file. Send it again with allowLargeDeletion.';
const skillMd = (name: string, line = 'Quote the Growth tier.') =>
  `---\nname: ${name}\ndescription: Use when a client asks about ${name}.\n---\n# ${name}\n${line}\n`;
/** `n` bytes of plain words: one byte a character, and nothing the redactor masks. */
const text = (n: number) => 'The handbook says so. '.repeat(Math.ceil(n / 22)).slice(0, n);

type Input = Parameters<typeof putFile>[2];
let fx: Fixture;
let viaMcp: Caller; // a person's AI client
const put = (caller: Caller, input: Input) => putFile(fx.ctx, caller, input);
/** The refusal as the caller gets it: code, message and every other field. */
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Record<string, unknown>;
    return { code, message, extra };
  }
  throw new Error('Expected the write to be refused');
};
const count = async (query: ReturnType<typeof sql>) =>
  Number((await fx.admin.execute<{ n: number }>(query))[0]?.n);
const nodesAt = (path: string) =>
  count(sql`select count(*)::int as n from nodes where path = ${path}`);

beforeAll(async () => {
  fx = await setup();
  viaMcp = { ...fx.asA, via: 'mcp' };
  for (const [folder, policy] of [
    ['kept', 'review'],
    ['open', 'direct'],
    ['plain', 'inherit'],
  ] as const) {
    await put(fx.asA, { path: `${folder}/plan.md`, body: text(2000), baseVersion: 0 });
    await fx.setPolicy(folder, policy);
  }
  await put(fx.asA, { path: 'plain/replies/SKILL.md', body: skillMd('replies'), baseVersion: 0 });
});
afterAll(async () => {
  await fx?.close();
});

describe('what became a proposal is refused', () => {
  it("an agent's and an AI client's write into a review folder, and names no reviewer and no folder", async () => {
    for (const caller of [fx.asAgent, viaMcp]) {
      expect(
        await refusal(put(caller, { path: 'kept/plan.md', body: text(1900), baseVersion: 1 })),
      ).toEqual({ ...REFUSED, extra: {} });
      expect(
        await refusal(put(caller, { path: 'kept/sub/new.md', body: 'new', baseVersion: 0 })),
      ).toEqual({ ...REFUSED, extra: {} });
    }
    expect(await fx.currentVersion('kept/plan.md')).toBe(1);
    // Nothing of a refused new file stays: not the file, not the folder made for it.
    expect(await nodesAt('kept/sub/new.md')).toBe(0);
    expect(await nodesAt('kept/sub')).toBe(0);
  });

  it('propose: true, from a person, their AI client and an agent, in any folder', async () => {
    for (const caller of [fx.asA, viaMcp, fx.asAgent]) {
      for (const path of ['open/plan.md', 'plain/plan.md', 'kept/plan.md']) {
        expect(
          await refusal(put(caller, { path, body: text(1900), baseVersion: 1, propose: true })),
        ).toEqual({ ...REFUSED, extra: {} });
        expect(await fx.currentVersion(path)).toBe(1);
      }
    }
  });

  it("an agent's and an AI client's write to a skill's files where no folder sets a policy", async () => {
    for (const caller of [fx.asAgent, viaMcp]) {
      for (const [path, body, baseVersion] of [
        ['plain/replies/SKILL.md', skillMd('replies', 'Quote the Scale tier.'), 1],
        ['plain/replies/scripts/run.sh', '#!/bin/sh\necho hi\n', 0],
        ['plain/quoting/SKILL.md', skillMd('quoting'), 0],
      ] as const) {
        expect(await refusal(put(caller, { path, body, baseVersion }))).toEqual({
          ...REFUSED,
          extra: {},
        });
      }
    }
    expect(await fx.currentVersion('plain/replies/SKILL.md')).toBe(1);
    expect(await nodesAt('plain/quoting')).toBe(0);
    expect(await count(sql`select count(*)::int as n from skill_versions`)).toBe(1);
  });

  it('an import is no way round: an agent sends any change with changeKind import', async () => {
    for (const [path, baseVersion] of [
      ['kept/plan.md', 1],
      ['kept/imported.md', 0],
      ['plain/replies/SKILL.md', 1],
    ] as const) {
      expect(
        await refusal(
          put(fx.asAgent, {
            path,
            body: path.endsWith('SKILL.md') ? skillMd('replies', 'Imported.') : text(1900),
            baseVersion,
            changeKind: 'import',
          }),
        ),
      ).toEqual({ ...REFUSED, extra: {} });
    }
  });

  it('a skill change sent for review (mode ask), and says to publish it', async () => {
    expect(
      await refusal(
        publishSkill(fx.ctx, fx.asA, {
          name: 'replies',
          mode: 'ask',
          files: [{ path: 'SKILL.md', body: skillMd('replies', 'Asked.'), baseVersion: 1 }],
        }),
      ),
    ).toEqual({
      code: 'forbidden',
      message: 'A skill change is not held for review any more. Publish it instead.',
      extra: {},
    });
  });

  it('keeps the refusals that came before it: a stale baseVersion, and propose under me/', async () => {
    expect(
      await refusal(put(fx.asAgent, { path: 'kept/plan.md', body: 'x', baseVersion: 7 })),
    ).toMatchObject({ code: 'conflict', extra: { currentVersion: 1 } });
    expect(
      await refusal(put(fx.asA, { path: 'me/x.md', body: 'x', baseVersion: 0, propose: true })),
    ).toMatchObject({ code: 'invalid_request' });
  });
});

describe('what was allowed without a proposal stays', () => {
  it("a person's own write, in a review folder and to a skill", async () => {
    await put(fx.asA, { path: 'kept/person.md', body: 'one', baseVersion: 0 });
    expect(
      await put(fx.asA, { path: 'kept/person.md', body: 'two', baseVersion: 1 }),
    ).toMatchObject({ version: 2, changeKind: 'edit' });
    expect(
      await put(fx.asA, { path: 'plain/mine/SKILL.md', body: skillMd('mine'), baseVersion: 0 }),
    ).toMatchObject({ version: 1 });
  });

  it("an agent's write into a direct folder, a skill there too, and into one with no policy", async () => {
    expect(
      await put(fx.asAgent, { path: 'open/agent.md', body: 'one', baseVersion: 0 }),
    ).toMatchObject({ version: 1 });
    expect(
      await put(fx.asAgent, {
        path: 'open/pricing/SKILL.md',
        body: skillMd('pricing'),
        baseVersion: 0,
      }),
    ).toMatchObject({ version: 1 });
    expect(
      await put(fx.asAgent, { path: 'plain/agent.md', body: 'one', baseVersion: 0 }),
    ).toMatchObject({ version: 1 });
  });

  it("an agent's import, new and again, as the daily job sends it", async () => {
    for (const folder of ['open', 'plain']) {
      const path = `${folder}/page.md`;
      const send = (body: string, baseVersion: number) =>
        put(fx.asAgent, { path, body, baseVersion, changeKind: 'import' });
      expect(await send(text(1500), 0)).toMatchObject({ version: 1, changeKind: 'import' });
      expect(await send(text(1400), 1)).toMatchObject({ version: 2, changeKind: 'import' });
    }
  });
});

describe('an import that would delete most of a file', () => {
  const small = (path: string, more: Partial<Input> = {}): Input => ({
    path,
    body: text(100),
    baseVersion: 1,
    changeKind: 'import',
    ...more,
  });

  it('is refused with 409 large_deletion, which says how to send it again', async () => {
    for (const path of ['open/plan.md', 'plain/plan.md']) {
      expect(await refusal(put(fx.asAgent, small(path)))).toEqual({
        code: 'large_deletion',
        message: LARGE_IMPORT,
        extra: { path, keptPercent: 5 },
      });
      expect(
        await refusal(put(fx.asAgent, small(path, { allowLargeDeletion: false }))),
      ).toMatchObject({ code: 'large_deletion' });
      expect(await fx.currentVersion(path)).toBe(1);
    }
  });

  it('goes through with allowLargeDeletion where the caller may write, and the event says so', async () => {
    const file = await put(fx.asAgent, small('open/plan.md', { allowLargeDeletion: true }));
    expect(file).toMatchObject({ version: 2, changeKind: 'import', sizeBytes: 100 });
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
       where action = 'file.write' and resource_id = ${file.id} order by seq desc limit 1`);
    expect(event?.detail).toMatchObject({ guard: 'large_deletion', oldBytes: 2000, newBytes: 100 });
  });

  it('where only people may write is told so at once, with allowLargeDeletion or without', async () => {
    // Told to send it again with allowLargeDeletion, it would only be refused a second time.
    const skill = { path: 'plain/replies/SKILL.md', body: skillMd('replies'), baseVersion: 1 };
    await put(fx.asA, { ...skill, body: skillMd('replies', text(2000)) });
    for (const allowLargeDeletion of [undefined, true]) {
      for (const input of [
        small('kept/plan.md', { allowLargeDeletion }),
        small('open/plan.md', { allowLargeDeletion, baseVersion: 2, propose: true }),
        small(skill.path, { allowLargeDeletion, body: skill.body, baseVersion: 2 }),
      ]) {
        expect(await refusal(put(fx.asAgent, input))).toEqual({ ...REFUSED, extra: {} });
      }
    }
    expect(await fx.currentVersion('kept/plan.md')).toBe(1);
    expect(await fx.currentVersion(skill.path)).toBe(2);
  });

  it('opens only for an import: any other write by an agent stays refused, as before', async () => {
    for (const caller of [fx.asAgent, viaMcp]) {
      const answer = await refusal(
        put(caller, small('plain/plan.md', { changeKind: undefined, allowLargeDeletion: true })),
      );
      expect(answer).toMatchObject({ code: 'large_deletion', extra: { keptPercent: 5 } });
      expect(answer.message).toMatch(/change only the parts that are wrong/);
    }
    expect(await fx.currentVersion('plain/plan.md')).toBe(1);
  });

  it('never stops a person, who needs no option', async () => {
    expect(await put(fx.asA, small('plain/plan.md'))).toMatchObject({ version: 2 });
  });
});

describe('no path leads from a write to a new row in improvements', () => {
  it('stored none for all of the above', async () => {
    expect(await count(sql`select count(*)::int as n from improvements`)).toBe(0);
  });

  it('and nothing outside improvements/ calls what stores one', () => {
    const src = new URL('../../src/', import.meta.url).pathname;
    const callers = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
      (file) =>
        file.endsWith('.ts') &&
        !file.startsWith('improvements/') &&
        /\bpropose(Bare)?Improvement\(/.test(readFileSync(join(src, file), 'utf8')),
    );
    expect(callers).toEqual([]);
  });
});
