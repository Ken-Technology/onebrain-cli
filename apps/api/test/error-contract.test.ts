// The error surface of the hardening project (AMEM-90): the codes later tasks throw, answered with
// their status and their fields, through the API's error handler. No database is reached.
import { alreadyAnswered, DomainError, everyAgentEnded } from '@onebrain/domain';
import { expect, it, vi } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { errors, limited, tooLarge } from '../src/routes/shared.ts';
import { ErrorSchema } from '../src/schemas/common.ts';
import { authed, send, testApp, W } from './helpers.ts';

/** What the API answers when the domain throws `error`: the fake authenticate throws it. */
async function replyTo(error: DomainError) {
  const app = testApp(async () => {
    throw error;
  });
  const response = await app.request(`${W}/tree`, { headers: authed });
  return { status: response.status, body: await response.json() };
}

it('answers file_too_large with 413, the size sent and the largest allowed', async () => {
  const message =
    'The file is 1000001 bytes. The largest file this server stores is 1000000 bytes.';
  expect(
    await replyTo(
      new DomainError('file_too_large', message, { sizeBytes: 1_000_001, maxBytes: 1_000_000 }),
    ),
  ).toEqual({
    status: 413,
    body: {
      error: { code: 'file_too_large', message, sizeBytes: 1_000_001, maxBytes: 1_000_000 },
    },
  });
});

it('answers key_paused with 403, the reason and the time of the pause', async () => {
  const message =
    'This key is paused after 50 large deletions or deletes in 10 minutes, or 1000 in 24 hours. It can still read. A workspace admin can resume it: onebrain admin keys resume <agent> <key id>';
  const extra = { reason: 'large_deletions', pausedAt: '2026-11-15T10:42:07.000Z' };
  expect(await replyTo(new DomainError('key_paused', message, extra))).toEqual({
    status: 403,
    body: { error: { code: 'key_paused', message, ...extra } },
  });
});

it('answers source_too_large with 413, the size sent and the largest allowed', async () => {
  const message =
    'The source is 8000001 bytes. The largest source this server stores is 8000000 bytes.';
  const extra = { sizeBytes: 8_000_001, maxBytes: 8_000_000 };
  expect(await replyTo(new DomainError('source_too_large', message, extra))).toEqual({
    status: 413,
    body: { error: { code: 'source_too_large', message, ...extra } },
  });
});

it('answers a refusal that says why with its code, its status and the reason', async () => {
  for (const [code, status, extra] of [
    ['conflict', 409, { reason: 'path_taken' }],
    ['conflict', 409, { reason: 'name_taken' }],
    ['conflict', 409, { reason: 'cannot_write' }],
    ['forbidden', 403, { reason: 'not_reviewer' }],
    ['invalid_request', 400, { reason: 'macro' }],
    ['file_too_large', 413, { reason: 'quota', limit: 2_000_000_000 }],
    ['not_invited', 403, { reason: 'email_unverified' }],
    ['untrusted_content', 422, { path: 'notes/vendors.md' }],
  ] as const) {
    expect(await replyTo(new DomainError(code, 'Refused', extra))).toEqual({
      status,
      body: { error: { code, message: 'Refused', ...extra } },
    });
  }
});

it('answers each refusal of an answer on the message board with the reason a program reads', async () => {
  const mara = 'Mara already answered. Open the talk again to see what they wrote.';
  for (const [refusal, status, code, message, reason] of [
    [alreadyAnswered(mara), 409, 'conflict', mara, 'answered'],
    [
      everyAgentEnded(),
      409,
      'conflict',
      'Every agent in this talk has ended, so nobody would read it',
      'ended',
    ],
  ] as const) {
    const reply = await replyTo(refusal);
    expect(reply).toEqual({ status, body: { error: { code, message, reason } } });
    expect(ErrorSchema.safeParse(reply.body).error).toBeUndefined();
  }
});

it('answers a body of the wrong media type with 415 and the error envelope', async () => {
  // A form route sent JSON: the router refuses the media type before the schema.
  const body = { path: 'notes/plan.pdf', baseVersion: 0, body: 'Quarterly plan' };
  const response = await send(testApp(), ['PUT', `${W}/files/original`, body]);
  expect(response.status).toBe(415);
  expect(await response.json()).toMatchObject({ error: { code: 'unsupported_media_type' } });
});

it('answers a deadlock and a serialization failure with 503 busy and Retry-After: 1, logs no error and records nothing', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const noted = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    for (const code of ['40P01', '40001']) {
      const app = testApp(async () => {
        // As Drizzle wraps a postgres.js error: the message holds the query's parameters.
        throw Object.assign(
          new Error('Failed query: select secret_parameter', {
            cause: { code, message: 'deadlock detected' },
          }),
          { name: 'DrizzleQueryError' },
        );
      });
      const response = await app.request(`${W}/tree`, { headers: authed });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(await response.json()).toEqual({
        error: {
          code: 'busy',
          message: 'The database was busy with another change. Send the request again in a second.',
        },
      });
    }
    expect(logged).not.toHaveBeenCalled();
    const lines = noted.mock.calls.map(([line]) => JSON.parse(String(line)));
    // Each 503 also leaves the request log's warning (app.ts, DEV-16069).
    const answered = expect.objectContaining({
      level: 'warn',
      message: 'Slow or failed request',
      status: 503,
    });
    expect(lines).toEqual([
      expect.objectContaining({ level: 'warn', message: 'The database was busy', code: '40P01' }),
      answered,
      expect.objectContaining({ level: 'warn', message: 'The database was busy', code: '40001' }),
      answered,
    ]);
    expect(noted.mock.calls.join('\n')).not.toContain('secret_parameter');
  } finally {
    logged.mockRestore();
    noted.mockRestore();
  }
});

it('declares the 503 busy answer with Retry-After on every operation', () => {
  expect(errors[503].content['application/json'].schema).toBe(ErrorSchema);
  expect(Object.keys(errors[503].headers.shape)).toEqual(['Retry-After']);
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  };
  const missing = Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([, op]) => !op.responses['503'])
      .map(([method]) => `${method} ${path}`),
  );
  expect(missing).toEqual([]);
});

type Field = { type?: string; enum?: string[]; format?: string; description?: string };
const NEW_FIELDS = [
  'kind',
  'limit',
  'retryAfterSeconds',
  'sizeBytes',
  'maxBytes',
  'reason',
  'pausedAt',
  'access',
  'forgottenId',
  'duplicateOf',
  'keptPercent',
  'path',
];

it('declares the twelve new fields of the error, each optional and described', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    components: {
      schemas: {
        Error: { properties: { error: { properties: Record<string, Field>; required: string[] } } };
      };
    };
  };
  const shape = doc.components.schemas.Error.properties.error;
  expect(Object.keys(shape.properties)).toEqual([
    'code',
    'message',
    'currentVersion',
    ...NEW_FIELDS,
  ]);
  expect(shape.required).toEqual(['code', 'message']);
  expect(shape.properties).toMatchObject({
    kind: { type: 'string', enum: ['write', 'search'] },
    limit: { type: 'integer' },
    retryAfterSeconds: { type: 'integer' },
    sizeBytes: { type: 'integer' },
    maxBytes: { type: 'integer' },
    reason: {
      type: 'string',
      enum: [
        'large_deletions',
        'own_proposal',
        'not_reviewer',
        'path_taken',
        'name_taken',
        'cannot_write',
        'unsupported_type',
        'type_mismatch',
        'macro',
        'in_skill',
        'original',
        'quota',
        'storage_full',
        'email_unverified',
        'task_state',
        'tentative',
        'secrets',
        'already_running',
        'answered',
        'ended',
      ],
    },
    pausedAt: { type: 'string', format: 'date-time' },
    access: { type: 'object' },
    forgottenId: { type: 'string', format: 'uuid' },
    duplicateOf: { type: 'object' },
    keptPercent: { type: 'integer' },
    path: { type: 'string' },
  });
  for (const name of NEW_FIELDS) {
    expect(shape.properties[name]?.description, name).toMatch(/^On \d{3} /);
  }
});

it('gives routes a 413 and a 429 to declare, with the error shape, the 429 with Retry-After', () => {
  expect(tooLarge[413].content['application/json'].schema).toBe(ErrorSchema);
  expect(limited[429].content['application/json'].schema).toBe(ErrorSchema);
  expect(Object.keys(limited[429].headers.shape)).toEqual(['Retry-After']);
});
