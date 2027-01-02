// DEV-32902: the skills list and the brief read the key's row once for the descriptions they show, not
// once for each skill. A search does the same for its texts (search/trips.test.ts).
import { log } from '@onebrain/core';
import { createDb, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBrief } from '../../src/brief/brief.ts';
import { clearBriefCache } from '../../src/brief/cache.ts';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import type { Ctx } from '../../src/index.ts';
import { listSkills } from '../../src/skills/list.ts';
import { describeReleases, type ReleaseRow, releasesQuery } from '../../src/skills/load.ts';
import { type Fixture, setup } from '../search/fixture.ts';
import { wire } from '../wire.ts';
import { skillMd } from './fixture.ts';

const COLUMN = 'skill_versions.frontmatter_enc';
// Every description that is opened, which still happens: the key it was opened with, the same bytes the
// batch holds and not a copy of them, whether they were a key at that moment, and the release's id.
const opened = vi.hoisted((): { key: Uint8Array; live: boolean; release: string }[] => []);
vi.mock('../../src/crypto/aes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/crypto/aes.ts')>();
  return {
    ...actual,
    openWith: (...args: Parameters<typeof actual.openWith>) => {
      const [, key, , aad] = args;
      // header (3) | workspace id (16) | row id (16) | column: aadOf in crypto/fields.ts
      const at = Buffer.from(aad);
      if (at.toString('utf8', 35) === COLUMN) {
        const release = at.toString('hex', 19, 35);
        opened.push({ key, live: key.some((byte) => byte !== 0), release });
      }
      return actual.openWith(...args);
    },
  };
});

const NAMES = ['call-notes', 'reply-pricing', 'weekly-report'];
const KEY = 'from "workspace_keys"';
let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let ctx: Ctx;

beforeAll(async () => {
  fx = await setup();
  for (const name of NAMES) {
    const body = skillMd(name, `Use for ${name}.`);
    await putFile(fx.ctx, fx.asA, { path: `ops/skills/${name}/SKILL.md`, body, baseVersion: 0 });
  }
  through = await wire(fx.database.appUrl);
  ctx = { ...fx.ctx, db: createDb(through.url, { max: 1 }) };
});
afterAll(async () => {
  await ctx?.db.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});
beforeEach(() => {
  clearBriefCache();
  opened.length = 0;
});

const state = (to: string) =>
  fx.admin.execute(sql`update workspace_keys set state = ${to} where workspace_id = ${fx.kenso}`);
const audited = async () =>
  (await fx.admin.execute(sql`select count(*)::int as n from audit_events`))[0]?.n;
const described = NAMES.map((name) => `Use for ${name}.`);
/** The id of each skill's newest release, in the order of NAMES. */
const releaseIds = async () => {
  const rows = await fx.admin.execute<ReleaseRow>(sql`${releasesQuery(sql`true`)} order by s.name`);
  return rows.map((row) => row.release_id) as [string, string, string];
};
/** The releases whose descriptions were opened since the last reset, as releaseIds writes them. */
const openedIds = (ids: string[]) =>
  opened.map(({ release }) => ids.find((id) => id.replaceAll('-', '') === release) ?? release);

const READS = [
  {
    name: 'the skills list',
    run: async () => (await listSkills(ctx, fx.asA)).data.map((skill) => skill.description),
    /** The statement right before the descriptions are opened. */
    before: 'from node_facts_meta(',
  },
  {
    name: 'the brief',
    run: async () => {
      const { text } = await getBrief(ctx, fx.asA, {});
      return text.match(/Use for [a-z-]+\./g);
    },
    before: 'join lateral (select id, version, files, frontmatter_enc',
  },
];

describe.each(READS)('$name', ({ run, before }) => {
  it('reads the key twice, however many skills it shows: first of all, and right before the texts', async () => {
    through.reset();
    expect(await run()).toEqual(described);
    const sent = through.sent();
    const reads = sent.flatMap((text, i) => (text.includes(KEY) ? [i] : []));
    expect(reads, sent.join('\n')).toHaveLength(2);
    expect(sent[(reads[1] as number) - 1]).toContain(before);
  });

  it('answers 423 for a key revoked before it, and for one revoked before the texts are opened', async () => {
    const already = await audited();
    try {
      await state('revoked');
      await expect(run()).rejects.toMatchObject({ code: 'key_revoked' });
      await state('active');
      // Behind the first check: every row is read, and none of them opens.
      let reads = 0;
      through.after(async (statement) => {
        if (statement.includes(KEY)) reads += 1;
        if (statement.includes(before)) await state('revoked');
        return undefined;
      });
      await expect(run()).rejects.toMatchObject({ code: 'key_revoked' });
      expect(reads).toBe(2);
      expect(await audited()).toBe(already);
    } finally {
      through.after();
      await state('active');
    }
    expect(await run()).toEqual(described);
  });

  // The one thing a batch gives up: a key revoked right behind the read opens the rest of that batch too.
  // No statement goes out between the read and the last text, so nothing waits in between.
  it('opens the one batch whose read a revoke came behind, and nothing after it', async () => {
    let reads = 0;
    through.reset();
    through.after(async (statement) => {
      if (statement.includes(KEY) && ++reads === 2) await state('revoked');
      return undefined;
    });
    try {
      expect(await run()).toEqual(described);
      expect(reads).toBe(2);
      clearBriefCache();
      await expect(run()).rejects.toMatchObject({ code: 'key_revoked' });
    } finally {
      through.after();
      await state('active');
    }
  });

  it('zeroes its copy of the key when the batch ends, also when a description does not open', async () => {
    const zeroed = () => opened.map(({ key, live }) => [live, key.every((byte) => byte === 0)]);
    expect(await run()).toEqual(described);
    expect(zeroed()).toEqual(NAMES.map(() => [true, true]));

    clearBriefCache();
    opened.length = 0;
    const [, second] = await releaseIds();
    const flip = () =>
      fx.admin.execute(sql`
        update skill_versions set frontmatter_enc = set_byte(frontmatter_enc, 20, get_byte(frontmatter_enc, 20) # 1)
        where id = ${second}`);
    await flip();
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
    try {
      await expect(run()).rejects.toMatchObject({ name: 'IntegrityError', reason: 'bad_tag' });
      expect(zeroed()).toEqual([
        [true, true],
        [true, true],
      ]);
    } finally {
      logged.mockRestore();
      await flip();
    }
    expect(await run()).toEqual(described);
  });

  // The brief's own 10 minutes (brief/cache.ts) are the one place a description is kept, and
  // clearBriefCache empties it here. Everything else has to come from the row again.
  it('opens every description again for the next request, and answers what its row holds then', async () => {
    const ids = await releaseIds();
    expect(await run()).toEqual(described);
    expect(openedIds(ids)).toEqual(ids);

    clearBriefCache();
    opened.length = 0;
    expect(await run()).toEqual(described); // the same rows, byte for byte
    expect(openedIds(ids)).toEqual(ids);

    // Another text under the same release id, which no write of the product does.
    const store = (description: string) =>
      fx.admin.transaction(async (tx) => {
        const text = `name: reply-pricing\ndescription: ${description}`;
        const bytes = Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, COLUMN, ids[1], text));
        await tx.execute(
          sql`update skill_versions set frontmatter_enc = ${bytes} where id = ${ids[1]}`,
        );
      });
    clearBriefCache();
    try {
      await store('Use for new-prices.');
      expect(await run()).toEqual([described[0], 'Use for new-prices.', described[2]]);
    } finally {
      await store('Use for reply-pricing.');
    }
  });
});

// Between the rows and the facts another connection takes one skill away from the caller. The brief has
// no such moment: one statement reads its rows, and the next one is the key's.
it('the skills list leaves out a skill hidden since its row was read, and never opens its description', async () => {
  const ids = await releaseIds();
  const access = (to: string) =>
    fx.admin.execute(
      sql`update nodes set access = ${to} where path = 'ops/skills/reply-pricing' and workspace_id = ${fx.kenso}`,
    );
  let rows = 0;
  through.after(async (statement) => {
    if (statement.includes('join lateral (select id, version, files, frontmatter_enc')) {
      rows += 1;
      await access('restricted');
    }
    return undefined;
  });
  try {
    const { data } = await listSkills(ctx, fx.asA);
    expect(rows).toBe(1);
    expect.soft(data.map(({ name, description }) => [name, description])).toEqual([
      ['call-notes', 'Use for call-notes.'],
      ['weekly-report', 'Use for weekly-report.'],
    ]);
    expect.soft(openedIds(ids)).toEqual([ids[0], ids[2]]);
  } finally {
    through.after();
    await access('open');
  }
  expect((await listSkills(ctx, fx.asA)).data).toHaveLength(3);
});

it('a batch answers for its own releases, not for those of an earlier one', async () => {
  const of = (name: string) =>
    withPrincipal(ctx.db, fx.asA, async (tx) => {
      const rows = await tx.execute<ReleaseRow>(releasesQuery(sql`s.name = ${name}`));
      return [...(await describeReleases(tx, ctx, fx.asA, rows)).values()];
    });
  expect(await of('call-notes')).toEqual(['Use for call-notes.']);
  expect(await of('weekly-report')).toEqual(['Use for weekly-report.']);
});

it('a workspace without skills reads the key once, for the check', async () => {
  through.reset();
  const nothing = { ...fx.asA, kind: 'agent' as const, pathPrefix: 'clients' };
  expect((await listSkills(ctx, nothing)).data).toEqual([]);
  expect(through.sent().filter((text) => text.includes(KEY))).toHaveLength(1);
});
