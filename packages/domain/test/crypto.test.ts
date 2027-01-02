import { execFileSync } from 'node:child_process';
import { createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { log } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { openV1, sealV1, sealWith, V2_HEADER } from '../src/crypto/aes.ts';
import {
  aadOf,
  aadV1,
  COMPRESS_MAX_BYTES,
  COMPRESS_MIN_BYTES,
  cachedKeyCount,
  heldFieldDecrypter,
  withFieldEncrypter,
} from '../src/crypto/fields.ts';
import {
  decryptField,
  encryptField,
  fieldDecrypter,
  hashField,
  IntegrityError,
  KEY_GENERATION,
  keyStoreMismatch,
  LocalKeyStore,
  V1_OVERHEAD,
} from '../src/crypto/index.ts';
import { DomainError } from '../src/errors.ts';
import { testCaller } from './helpers.ts';
import { recordingDb } from './loop/helpers.ts';

const COLUMN = 'file_versions.body_enc';
const kekFile = (bytes = 32) => {
  const file = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(file, randomBytes(bytes).toString('base64'));
  return file;
};

let database: TestDatabase;
let admin: Db;
let app: Db;
let keys: LocalKeyStore;
let caller: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  keys = new LocalKeyStore(kekFile());
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Kenso',
    ownerEmail: 'Admin@Test',
    workspace: 'kenso',
  });
  caller = testCaller({
    principalId: made.ownerPrincipalId,
    workspaceId: made.workspaceId as string,
  });
});
afterAll(() => database?.drop());

describe('bootstrap', () => {
  it('creates the organization, the owner, the workspace, its admin and an active key', async () => {
    const [row] = await admin.$client`
      select o.name, p.email, om.role as org_role, w.slug, wm.role as ws_role, k.state, k.key_store
      from organizations o
      join organization_members om on om.organization_id = o.id
      join principals p on p.id = om.principal_id
      join workspaces w on w.organization_id = o.id
      join workspace_members wm on wm.workspace_id = w.id and wm.principal_id = p.id
      join workspace_keys k on k.workspace_id = w.id`;
    expect({ ...row }).toEqual({
      name: 'Kenso',
      email: 'admin@test',
      org_role: 'owner',
      slug: 'kenso',
      ws_role: 'admin',
      state: 'active',
      key_store: 'local',
    });
  });

  it('returns the same ids when it runs again', async () => {
    const again = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: 'Kenso',
      ownerEmail: 'admin@test',
      workspace: 'kenso',
    });
    expect([again.ownerPrincipalId, again.workspaceId]).toEqual([
      caller.principalId,
      caller.workspaceId,
    ]);
    const [count] = await admin.$client`select count(*)::int as n from organizations`;
    expect(count?.n).toBe(1);
  });

  it('records the workspace and its folder for sessions in the audit log', async () => {
    const rows = await admin.$client`
      select seq, action, resource_kind, resource_id, actor_principal_id from audit_events
      where workspace_id = ${caller.workspaceId} order by seq`;
    // The owner's membership follows it: bootstrap inserts it with plain SQL, and
    // sql/92-access-audit.sql records that at commit, with the nil actor.
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        seq: '1',
        action: 'workspace.create',
        resource_kind: 'workspace',
        resource_id: caller.workspaceId,
        actor_principal_id: caller.principalId,
      },
      {
        seq: '2',
        action: 'folder.create',
        resource_kind: 'folder',
        resource_id: expect.any(String),
        actor_principal_id: caller.principalId,
      },
      {
        seq: '3',
        action: 'access.change',
        resource_kind: 'member',
        resource_id: expect.any(String),
        actor_principal_id: '00000000-0000-0000-0000-000000000000',
      },
    ]);
  });

  it('runs as a command and prints the organization id alone', () => {
    const script = fileURLToPath(new URL('../src/bootstrap.ts', import.meta.url));
    const out = execFileSync('node', [script, '--org', 'Second', '--owner-email', 'second@test'], {
      env: { ...process.env, DATABASE_URL: database.url },
      encoding: 'utf8',
    });
    expect(out.trim()).toMatch(/^[0-9a-f-]{36}$/);
  });
});

const ROW: string = randomUUID();
const seal = (text: string, column = COLUMN, rowId = ROW) =>
  withPrincipal(app, caller, (tx) =>
    encryptField(tx, { keys }, caller.workspaceId, column, rowId, text),
  );
const open = (bytes: Uint8Array, column = COLUMN, rowId = ROW) =>
  withPrincipal(app, caller, (tx) =>
    decryptField(tx, { keys }, caller.workspaceId, column, rowId, bytes),
  );
/** What open() throws for these bytes, and every line it logged at error level. */
const refused = async (bytes: Uint8Array, column = COLUMN, rowId = ROW) => {
  const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
  try {
    const error = await open(bytes, column, rowId).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    return { error, lines: logged.mock.calls };
  } finally {
    logged.mockRestore();
  }
};
const line = (reason: string, column = COLUMN, rowId = ROW) => [
  [
    'A stored value failed its integrity check',
    { workspaceId: caller.workspaceId, column, rowId, reason },
  ],
];

describe('field encryption', () => {
  it('round-trips text and stores no plaintext, in format v1', async () => {
    const text = 'Renewal is in March. Pricing tier: Growth.';
    const bytes = await seal(text);
    expect(Buffer.from(bytes).includes('Renewal')).toBe(false);
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0x01, 0x00, 0x01]);
    expect([V1_OVERHEAD, KEY_GENERATION]).toEqual([31, 1]);
    expect(bytes.length).toBe(31 + Buffer.byteLength(text));
    expect((await seal('')).length).toBe(31);
    expect(await open(bytes)).toBe(text);
  });

  it('uses a fresh nonce for every value', async () => {
    const [one, two] = [await seal('same'), await seal('same')];
    expect(Buffer.from(one).equals(Buffer.from(two))).toBe(false);
  });

  it('binds a value to its column', async () => {
    const { error, lines } = await refused(await seal('secret'), 'memories.text_enc');
    expect(error).toBeInstanceOf(IntegrityError);
    expect(error).toMatchObject({ reason: 'bad_tag' });
    expect(lines).toEqual(line('bad_tag', 'memories.text_enc'));
  });

  it('binds a value to its row: on another row of the same column it does not open', async () => {
    const other = randomUUID();
    const { error, lines } = await refused(await seal('secret'), COLUMN, other);
    expect(error).toBeInstanceOf(IntegrityError);
    expect(error).toMatchObject({ reason: 'bad_tag' });
    expect(lines).toEqual(line('bad_tag', COLUMN, other));
  });

  it('refuses a header with another key generation', async () => {
    const bytes = Buffer.from(await seal('secret'));
    bytes[2] = 0x02;
    const { error, lines } = await refused(bytes);
    expect(error).toMatchObject({ name: 'IntegrityError', reason: 'unknown_generation' });
    expect(lines).toEqual(line('unknown_generation'));
  });

  it('refuses a value without a v1 or v2 header: the old layout, a short value, another version', async () => {
    let bytes = Buffer.from(await seal('secret'));
    // Cut below, the nonce's first byte becomes byte 0: it must not be 0x01 or 0x02 by chance.
    while (bytes[3] === 0x01 || bytes[3] === 0x02) bytes = Buffer.from(await seal('secret'));
    const versionThree = Buffer.from(bytes);
    versionThree[0] = 0x03;
    for (const bad of [bytes.subarray(3), bytes.subarray(0, 30), versionThree]) {
      const { error, lines } = await refused(bad);
      expect(error).toMatchObject({ name: 'IntegrityError', reason: 'unknown_version' });
      expect(lines).toEqual(line('unknown_version'));
    }
  });

  it('fails with an error that is not a DomainError and says nothing of the value', async () => {
    const { error } = await refused(await seal('secret'), COLUMN, randomUUID());
    expect(error).not.toBeInstanceOf(DomainError);
    expect((error as Error).message).toBe('A stored value failed its integrity check');
  });

  it('refuses a row id that is not a uuid', async () => {
    await expect(seal('secret', COLUMN, 'not-a-row')).rejects.toThrow(/uuid/);
    await expect(open(await seal('secret'), COLUMN, 'not-a-row')).rejects.toThrow(/uuid/);
  });

  it('withFieldEncrypter seals each value for its own row and column, with one read of the key', async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    const [text, asked] = ['agent_messages.text_enc', 'agent_talks.question_enc'];
    const { db, statements } = recordingDb(app, { selects: true });
    const [first, second] = await withPrincipal(db, caller, (tx) =>
      withFieldEncrypter(tx, { keys }, caller.workspaceId, (encrypt) => [
        encrypt(text, one, 'first'),
        encrypt(asked, two, 'second'),
      ]),
    );
    expect(statements.filter(({ sql }) => sql.includes('workspace_keys'))).toHaveLength(1);
    expect(await open(first as Uint8Array, text, one)).toBe('first');
    expect(await open(second as Uint8Array, asked, two)).toBe('second');
    expect((await refused(first as Uint8Array, text, two)).error).toBeInstanceOf(IntegrityError);
    const long = withPrincipal(app, caller, (tx) =>
      withFieldEncrypter(tx, { keys }, caller.workspaceId, (encrypt) =>
        encrypt(COLUMN, one, 'a file'),
      ),
    );
    await expect(long).rejects.toThrow(/is compressed/);
  });

  it('fieldDecrypter opens each value for its own row', async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    const [first, second] = [await seal('first', COLUMN, one), await seal('second', COLUMN, two)];
    const texts = await withPrincipal(app, caller, async (tx) => {
      const decrypt = await fieldDecrypter(tx, { keys }, caller.workspaceId);
      return [decrypt(COLUMN, one, first), decrypt(COLUMN, two, second)];
    });
    expect(texts).toEqual(['first', 'second']);
  });

  it('heldFieldDecrypter opens values after its transaction, and none once it has ended', async () => {
    const texts = ['first', 'second'];
    const ids = texts.map(() => randomUUID());
    const sealed = await Promise.all(texts.map((text, i) => seal(text, COLUMN, ids[i])));
    const { decrypt, end } = await withPrincipal(app, caller, (tx) =>
      heldFieldDecrypter(tx, { keys }, caller.workspaceId),
    );
    expect(sealed.map((bytes, i) => decrypt(COLUMN, ids[i] as string, bytes))).toEqual(texts);
    end();
    expect(() => decrypt(COLUMN, ids[0] as string, sealed[0] as Uint8Array)).toThrow(
      'A decrypter was used after its batch ended',
    );
  });

  it('unwraps the data key once and then uses the cache', async () => {
    const unwrap = vi.spyOn(keys, 'unwrap');
    await open(await seal('cached'));
    expect(unwrap.mock.calls.length).toBeLessThanOrEqual(1);
    unwrap.mockRestore();
  });

  it('drops an unwrapped data key when its 5 minutes are up, with no further request', async () => {
    const FIVE_MINUTES = 5 * 60_000;
    // setTimeout and Date only: the database driver keeps its other timers and its I/O.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const unwrap = vi.spyOn(keys, 'unwrap');
    try {
      // The cases above cached this workspace's key on the real clock: that entry expires here.
      vi.advanceTimersByTime(FIVE_MINUTES + 1);
      await seal('one');
      expect(unwrap).toHaveBeenCalledTimes(1);
      expect(cachedKeyCount()).toBe(1);
      vi.advanceTimersByTime(FIVE_MINUTES + 1);
      expect(cachedKeyCount()).toBe(0);
      await seal('two');
      expect(unwrap).toHaveBeenCalledTimes(2);

      // setSystemTime moves Date and leaves each timer's time left: the entry expires while its
      // timer has 4 minutes to go, so the next request replaces it ...
      vi.advanceTimersByTime(60_000);
      vi.setSystemTime(Date.now() + 4 * 60_000);
      await seal('three');
      expect(unwrap).toHaveBeenCalledTimes(3);
      // ... and the older timer, firing now, leaves the newer entry alone.
      vi.advanceTimersByTime(4 * 60_000);
      expect(cachedKeyCount()).toBe(1);
      const bytes = await seal('four');
      const decrypt = await withPrincipal(app, caller, (tx) =>
        fieldDecrypter(tx, { keys }, caller.workspaceId),
      );
      expect(unwrap).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(60_000 + 1);
      expect(cachedKeyCount()).toBe(0);
      // The dropped entry's key was zeroed, but a decrypter made before holds its own copy.
      expect(decrypt(COLUMN, ROW, bytes)).toBe('four');
    } finally {
      unwrap.mockRestore();
      vi.useRealTimers();
    }
  });

  it('refuses at once when the key is revoked, cache or not', async () => {
    const bytes = await seal('before');
    await admin.$client`update workspace_keys set state = 'revoked' where workspace_id = ${caller.workspaceId}`;
    await expect(open(bytes)).rejects.toMatchObject({ code: 'key_revoked' });
    await expect(seal('after')).rejects.toMatchObject({ code: 'key_revoked' });
    await expect(hash('after')).rejects.toMatchObject({ code: 'key_revoked' });
    await admin.$client`update workspace_keys set state = 'active' where workspace_id = ${caller.workspaceId}`;
    expect(await open(bytes)).toBe('before');
  });
});

/** A captured session as the session-end hook sends it: one JSON record per line, as Claude Code writes them. */
const session = (turns: number) => {
  const sessionId = randomUUID();
  const lines: string[] = [];
  let parentUuid: string | null = null;
  for (let i = 0; i < turns; i++) {
    const uuid = randomUUID();
    const common = {
      parentUuid,
      isSidechain: false,
      cwd: '/home/dev/projects/acme-app',
      sessionId,
      version: '2.1.3',
      gitBranch: 'main',
      uuid,
      timestamp: new Date(Date.UTC(2026, 10, 24, 9, 0, i)).toISOString(),
    };
    const toolId = `toolu_${randomBytes(12).toString('hex')}`;
    lines.push(
      JSON.stringify(
        i % 2 === 0
          ? {
              ...common,
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: toolId,
                    content: ` ✓ packages/domain/test/sources/read.test.ts (${12 + (i % 7)} tests) ${400 + i}ms\n Test Files  1 passed (1)\n      Tests  ${12 + (i % 7)} passed\n   Duration  ${(2 + i / 100).toFixed(2)}s`,
                  },
                ],
              },
            }
          : {
              ...common,
              type: 'assistant',
              message: {
                id: `msg_${randomBytes(12).toString('hex')}`,
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [
                  {
                    type: 'text',
                    text: `Step ${i}: the renewal email for Acme went out twice; checking the job that sends it.`,
                  },
                  {
                    type: 'tool_use',
                    id: toolId,
                    name: 'Bash',
                    input: {
                      command: `pnpm vitest run packages/domain/test/sources/read.test.ts -t "case ${i}"`,
                    },
                  },
                ],
                usage: { input_tokens: 1200 + i, output_tokens: 300 + (i % 50) },
              },
            },
      ),
    );
    parentUuid = uuid;
  }
  return `${lines.join('\n')}\n`;
};

describe('format v2: text compressed before it is sealed', () => {
  const SOURCE = 'source_items.content_enc';
  /** The workspace's data key, as the server unwraps it, to seal values the way a writer with the key could. */
  const workspaceKey = async () => {
    const [row] = await admin.$client`
      select wrapped_key, key_ref from workspace_keys where workspace_id = ${caller.workspaceId}`;
    return keys.unwrap(caller.workspaceId, row?.wrapped_key, row?.key_ref);
  };
  /** A v2 value of SOURCE for ROW whose tag is good, around `compressed` as stored. */
  const sealedV2 = async (compressed: Uint8Array, rowId = ROW) =>
    sealWith(
      V2_HEADER,
      await workspaceKey(),
      compressed,
      aadOf(V2_HEADER, caller.workspaceId, SOURCE, rowId),
    );

  it('compresses a session, then seals it: version 2, key generation 1, several times smaller, and it opens to the same text', async () => {
    const text = `${session(400)}{"note":"Zoë in 東京 🙂"}\n`;
    const size = Buffer.byteLength(text);
    expect(size).toBeGreaterThan(200_000);
    const bytes = await seal(text, SOURCE);
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0x02, 0x00, 0x01]);
    expect(bytes.length).toBeLessThan(size / 4);
    expect(Buffer.from(bytes).includes('renewal')).toBe(false);
    expect(await open(bytes, SOURCE)).toBe(text);
    const decrypt = await withPrincipal(app, caller, (tx) =>
      fieldDecrypter(tx, { keys }, caller.workspaceId),
    );
    expect(decrypt(SOURCE, ROW, bytes)).toBe(text);
  });

  it('compresses only the long texts of the columns that pay: a source or a file body of COMPRESS_MIN_BYTES or more', async () => {
    expect(COMPRESS_MIN_BYTES).toBe(1024);
    const at = 'a'.repeat(COMPRESS_MIN_BYTES);
    const under = 'a'.repeat(COMPRESS_MIN_BYTES - 1);
    for (const column of [SOURCE, 'file_versions.body_enc']) {
      const long = await seal(at, column);
      expect(long[0]).toBe(0x02);
      expect(await open(long, column)).toBe(at);
      const short = await seal(under, column);
      expect([short[0], short.length]).toEqual([0x01, 31 + under.length]);
      expect(await open(short, column)).toBe(under);
    }
    // Every other column stays v1, however long its text.
    const text = session(50);
    for (const column of ['memories.text_enc', 'chunks.text_enc', 'improvements.new_body_enc']) {
      const bytes = await seal(text, column);
      expect([bytes[0], bytes.length]).toEqual([0x01, 31 + Buffer.byteLength(text)]);
      expect(await open(bytes, column)).toBe(text);
    }
  });

  it('still opens a source stored in v1, before sources were compressed', async () => {
    const text = session(100);
    const old = sealV1(
      await workspaceKey(),
      Buffer.from(text, 'utf8'),
      aadV1(caller.workspaceId, SOURCE, ROW),
    );
    expect(await open(old, SOURCE)).toBe(text);
  });

  it('binds a v2 value to its row and its column, and refuses it with a byte changed', async () => {
    const bytes = await seal(session(40), SOURCE);
    const other = randomUUID();
    for (const [bad, column, rowId] of [
      [bytes, SOURCE, other],
      [bytes, 'file_versions.body_enc', ROW],
      [
        Buffer.concat([
          bytes.subarray(0, 40),
          Buffer.from([(bytes[40] ?? 0) ^ 1]),
          bytes.subarray(41),
        ]),
        SOURCE,
        ROW,
      ],
      [bytes.subarray(0, bytes.length - 1), SOURCE, ROW],
    ] as const) {
      const { error, lines } = await refused(bad, column, rowId);
      expect(error).toMatchObject({ name: 'IntegrityError', reason: 'bad_tag' });
      expect(lines).toEqual(line('bad_tag', column, rowId));
    }
  });

  it('binds the format to the value: a v2 value under a v1 header, or a v1 value under a v2 header, fails its tag', async () => {
    const compressed = Buffer.from(await seal(session(40), SOURCE));
    compressed[0] = 0x01; // would open to the compressed bytes as text if the header were not bound
    const plain = Buffer.from(await seal('short text', SOURCE));
    plain[0] = 0x02;
    for (const bad of [compressed, plain]) {
      const { error, lines } = await refused(bad, SOURCE);
      expect(error).toMatchObject({ name: 'IntegrityError', reason: 'bad_tag' });
      expect(lines).toEqual(line('bad_tag', SOURCE));
    }
  });

  it('refuses a v2 value with another key generation', async () => {
    const bytes = Buffer.from(await seal(session(40), SOURCE));
    bytes[2] = 0x02;
    const { error, lines } = await refused(bytes, SOURCE);
    expect(error).toMatchObject({ name: 'IntegrityError', reason: 'unknown_generation' });
    expect(lines).toEqual(line('unknown_generation', SOURCE));
  });

  it('refuses a v2 value that opens to more than COMPRESS_MAX_BYTES, or is not brotli, though its tag is good', async () => {
    expect(COMPRESS_MAX_BYTES).toBe(32 * 1024 * 1024);
    // A bomb: 32 MiB and one byte of zeros compress to a few hundred bytes.
    const bomb = brotliCompressSync(Buffer.alloc(COMPRESS_MAX_BYTES + 1));
    expect(bomb.length).toBeLessThan(10_000);
    for (const bad of [await sealedV2(bomb), await sealedV2(Buffer.from('not brotli at all'))]) {
      const { error, lines } = await refused(bad, SOURCE);
      expect(error).toMatchObject({ name: 'IntegrityError', reason: 'bad_compression' });
      expect((error as Error).message).toBe('A stored value failed its integrity check');
      expect(lines).toEqual(line('bad_compression', SOURCE));
    }
    // Exactly COMPRESS_MAX_BYTES still opens.
    const most = await sealedV2(brotliCompressSync(Buffer.alloc(COMPRESS_MAX_BYTES, 0x61)));
    expect((await open(most, SOURCE)).length).toBe(COMPRESS_MAX_BYTES);
  });

  it('seals a text longer than COMPRESS_MAX_BYTES in v1, so every value it writes opens', async () => {
    const text = 'a'.repeat(COMPRESS_MAX_BYTES + 1);
    const bytes = await seal(text, SOURCE);
    expect([bytes[0], bytes.length]).toEqual([0x01, 31 + text.length]);
    expect(await open(bytes, SOURCE)).toBe(text);
  });
});

describe('sealV1 and openV1', () => {
  it('open only with the same key and the same associated data, byte for byte', () => {
    const key = randomBytes(32);
    const aad = randomBytes(40);
    const bytes = sealV1(key, Buffer.from('text'), aad);
    expect(Buffer.from(openV1(key, bytes, aad)).toString('utf8')).toBe('text');
    const changed = Buffer.from(aad);
    changed[39] = (changed[39] ?? 0) ^ 1;
    expect(() => openV1(key, bytes, changed)).toThrow();
    expect(() => openV1(randomBytes(32), bytes, aad)).toThrow();
    expect(() => openV1(key, Buffer.from(bytes).subarray(3), aad)).toThrow();
  });
});

const hash = (text: string) =>
  withPrincipal(app, caller, (tx) => hashField(tx, { keys }, caller.workspaceId, text));

describe('hashField', () => {
  it('is a keyed hash: stable in the workspace, never the plain SHA-256 of the text', async () => {
    const one = await hash('private note');
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(await hash('private note')).toBe(one);
    expect(await hash('private note!')).not.toBe(one);
    expect(one).not.toBe(createHash('sha256').update('private note').digest('hex'));
  });

  it('gives the digest HMAC-SHA256 on the event loop gave, byte for byte', async () => {
    // hashField before hardening 38, verbatim, under the workspace's own data key: every stored
    // hash (body_hash, dedupe_key, content_hash) must still match a new one.
    const [row] = await admin.$client`
      select wrapped_key, key_ref from workspace_keys where workspace_id = ${caller.workspaceId}`;
    const dataKey = await keys.unwrap(caller.workspaceId, row?.wrapped_key, row?.key_ref);
    const hashKey = Buffer.from(
      hkdfSync('sha256', dataKey, Buffer.alloc(0), 'onebrain:hashField:v1', 32),
    );
    const before = (text: string) =>
      createHmac('sha256', hashKey).update(text, 'utf8').digest('hex');
    const texts = [
      '',
      'private note',
      'Zoë in 東京 🙂, a lone half \uD800 and \uDC00 of a pair',
      `folder:x\n${'Acme renewal is in March. '.repeat(320_000)}`, // 8 MB
    ];
    for (const text of texts) {
      expect(await hash(text)).toBe(before(text));
    }
  });
});

describe('LocalKeyStore', () => {
  it('wraps and unwraps a data key, and another key cannot unwrap it', async () => {
    const dataKey = randomBytes(32);
    const { wrappedKey, keyRef } = await keys.wrap('w1', dataKey);
    expect(keyRef).toMatch(/^local:[0-9a-f]{8}$/);
    expect(Buffer.from(await keys.unwrap('w1', wrappedKey, keyRef)).equals(dataKey)).toBe(true);
    await expect(keys.unwrap('w2', wrappedKey, keyRef)).rejects.toThrow();
    await expect(new LocalKeyStore(kekFile()).unwrap('w1', wrappedKey, keyRef)).rejects.toThrow();
  });

  it('refuses to unwrap a key another key file wrapped, naming both fingerprints', async () => {
    const { wrappedKey } = await keys.wrap('w1', randomBytes(32));
    await expect(keys.unwrap('w1', wrappedKey, 'local:00000000')).rejects.toThrow(
      `The workspace key was wrapped with local:00000000, but ONEBRAIN_KEK_FILE holds ${keys.keyRef()}`,
    );
  });

  it("is matched against the database's workspace keys", async () => {
    expect(await keyStoreMismatch(app, keys)).toBeNull();
    const other = new LocalKeyStore(kekFile());
    expect(await keyStoreMismatch(app, other)).toBe(
      `KEY_STORE is local: ONEBRAIN_KEK_FILE holds key ${other.keyRef()}, but the workspace keys were wrapped with ${keys.keyRef()}. Put back the key file this database was made with.`,
    );
  });

  it('does nothing in its constructor and refuses a key file that is not 32 bytes', async () => {
    expect(() => new LocalKeyStore('/does/not/exist')).not.toThrow();
    await expect(new LocalKeyStore(kekFile(16)).wrap('w1', randomBytes(32))).rejects.toThrow(
      /32 bytes/,
    );
  });
});
