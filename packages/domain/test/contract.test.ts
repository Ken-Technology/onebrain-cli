// The contract of the domain's exports: only what stays true however a function is written.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { describe, expect, it } from 'vitest';
import * as domain from '../src/index.ts';
import {
  busyError,
  type Ctx,
  DomainError,
  ERROR_STATUS,
  enqueueChunk,
  fromDatabaseError,
  isDatabaseAway,
  requireAdmin,
  requirePerson,
  SQLSTATE_FORBIDDEN,
  SQLSTATE_NO_WORKSPACE,
} from '../src/index.ts';
import { testCaller } from './helpers.ts';

describe('DomainError', () => {
  it('maps every code to its status', () => {
    expect(ERROR_STATUS).toEqual({
      invalid_request: 400,
      agent_is_owned: 400,
      unauthorized: 401,
      forbidden: 403,
      insufficient_scope: 403,
      not_invited: 403,
      key_paused: 403,
      not_found: 404,
      invite_not_valid: 404,
      conflict: 409,
      evidence_restricted: 409,
      outdated: 409,
      forgotten: 409,
      large_deletion: 409,
      already_known: 409,
      stale_cursor: 410,
      file_too_large: 413,
      source_too_large: 413,
      untrusted_content: 422,
      key_revoked: 423,
      too_many_requests: 429,
      limit_exceeded: 429,
      not_implemented: 501,
      busy: 503,
      unavailable: 503,
    });
  });

  it('carries its code and extra', () => {
    const error = new DomainError('conflict', 'Stale baseVersion', { currentVersion: 3 });
    expect(error).toBeInstanceOf(Error);
    expect([error.code, error.message, error.extra]).toEqual([
      'conflict',
      'Stale baseVersion',
      { currentVersion: 3 },
    ]);
  });

  it('turns a row-level security refusal and OB403 into forbidden, and nothing else', () => {
    const failed = (code: string, message: string) =>
      new Error('Failed query', { cause: { code, message } });
    const refused = failed('42501', 'new row violates row-level security policy for table "nodes"');
    expect(fromDatabaseError(refused)).toMatchObject({ code: 'forbidden' });
    expect(fromDatabaseError(refused.cause)).toMatchObject({ code: 'forbidden' });
    expect([SQLSTATE_FORBIDDEN, SQLSTATE_NO_WORKSPACE]).toEqual(['OB403', 'OB001']);
    expect(
      fromDatabaseError(failed(SQLSTATE_FORBIDDEN, 'Only an admin can do this')),
    ).toMatchObject({ code: 'forbidden', message: 'You may not change this' });
    // A missing grant and a query without its workspace are bugs, not the caller's doing.
    expect(fromDatabaseError(failed('42501', 'permission denied for table nodes'))).toBeNull();
    expect(fromDatabaseError(failed('42501', 'permission denied for function x'))).toBeNull();
    expect(fromDatabaseError(failed('OB001', 'app.workspace_id is not set'))).toBeNull();
    expect(fromDatabaseError(failed('23505', 'duplicate key'))).toBeNull();
    expect(fromDatabaseError(new DomainError('conflict', 'row-level security'))).toBeNull();
    // A deadlock and a serialization failure are busy (busyError), not a refusal.
    expect(fromDatabaseError(failed('40P01', 'deadlock detected'))).toBeNull();
    expect(fromDatabaseError(failed('40001', 'could not serialize access'))).toBeNull();
  });

  it('turns a deadlock, a serialization failure and a database that cannot be reached into busy', () => {
    const failed = (code: string, message = 'Failed query', details = {}) =>
      Object.assign(new Error(message, { cause: { code, message, ...details } }), {
        name: 'DrizzleQueryError',
        query: 'select 1',
        params: [],
      });
    const busy = {
      code: 'busy',
      message: 'The database was busy with another change. Send the request again in a second.',
      extra: {},
    };
    expect(busyError(failed('40P01', 'deadlock detected'))).toMatchObject(busy);
    expect(busyError(failed('40001', 'could not serialize access'))).toMatchObject(busy);
    expect(busyError(failed('40001', 'x').cause)).toMatchObject(busy);
    expect(ERROR_STATUS.busy).toBe(503);
    const away = {
      code: 'busy',
      message: 'The database cannot be reached right now. Send the request again in a few seconds.',
      extra: { retryAfterSeconds: 3 },
    };
    for (const code of ['CONNECT_TIMEOUT', 'ECONNREFUSED', '57P03']) {
      const socket = {
        address: '127.0.0.1',
        port: 5432,
        ...(code === 'CONNECT_TIMEOUT' ? { errno: code } : { syscall: 'connect', errno: -111 }),
      };
      const cause = Object.assign(new Error(code), { code, ...socket });
      const error = failed(code);
      Object.defineProperty(error, 'cause', { value: cause, enumerable: true });
      if (code === '57P03') cause.name = 'PostgresError';
      expect([busyError(error), isDatabaseAway(error)], code).toEqual([
        expect.objectContaining(away),
        true,
      ]);
      expect([busyError(error.cause), isDatabaseAway(error.cause)], code).toEqual([
        expect.objectContaining(away),
        true,
      ]);
    }
    for (const code of [
      '57P01',
      '57P02',
      'ECONNRESET',
      'EPIPE',
      'ETIMEDOUT',
      'CONNECTION_CLOSED',
      'CONNECTION_ENDED',
      'CONNECTION_DESTROYED',
      '42501',
      'OB403',
      '23505',
      '40000',
      '57014',
    ]) {
      expect(busyError(failed(code)), code).toBeNull();
    }
    expect(busyError(new DomainError('conflict', 'x'))).toBeNull();
    expect(busyError(new Error('no cause'))).toBeNull();
  });

  it('never calls another service a database because its socket error has the same code', () => {
    const fetchFailed = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
        code: 'ECONNREFUSED',
      }),
    });
    expect([busyError(fetchFailed), isDatabaseAway(fetchFailed)]).toEqual([null, false]);
    const copiedFields = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect failed'), {
        code: 'ECONNREFUSED',
        errno: -111,
        syscall: 'connect',
      }),
    });
    expect([busyError(copiedFields), isDatabaseAway(copiedFields)]).toEqual([null, false]);
    const drizzleNamed = Object.assign(new Error('Failed query', { cause: fetchFailed.cause }), {
      name: 'DrizzleQueryError',
    });
    expect([busyError(drizzleNamed), isDatabaseAway(drizzleNamed)]).toEqual([null, false]);
    for (const errno of [undefined, 'ECONNREFUSED']) {
      const other = Object.assign(new Error('Failed query', { cause: fetchFailed.cause }), {
        name: 'DrizzleQueryError',
      });
      (other.cause as { errno?: unknown }).errno = errno;
      expect([busyError(other), isDatabaseAway(other)]).toEqual([null, false]);
    }
    const timeout = Object.assign(new Error('server timed out'), {
      name: 'TimeoutError',
      code: 'CONNECT_TIMEOUT',
      errno: 'CONNECT_TIMEOUT',
      address: 'remote.example',
    });
    expect([busyError(timeout), isDatabaseAway(timeout)]).toEqual([null, false]);
  });
});

describe('the contract', () => {
  it('exports every content function, hook and helper', () => {
    const names = [
      'listTree',
      'createFolder',
      'updateFolder',
      'deleteNode',
      'getFile',
      'putFile',
      'listVersions',
      'restoreFile',
      'remember',
      'getMemory',
      'forget',
      'search',
      'listImprovements',
      'getImprovement',
      'acceptImprovement',
      'dismissImprovement',
      'listSkills',
      'getSkill',
      'exportSkill',
      'createSource',
      'requireScope',
      'requirePath',
      'requireAdmin',
      'requirePerson',
      'fromDatabaseError',
      'authenticate',
      'authenticateAgentKey',
      'assertCanWrite',
      'assertCanManage',
      'redact',
      'encryptField',
      'decryptField',
      'createWorkspaceKey',
      'LocalKeyStore',
      'recordAudit',
      'normalizePath',
      'isPrivatePath',
      'findNode',
      'ensureFolder',
      'effectiveWritePolicy',
      'proposeImprovement',
      'releaseSkill',
      'enqueueChunk',
      'createEmbedder',
    ];
    const exported = domain as Record<string, unknown>;
    expect(names.filter((name) => typeof exported[name] !== 'function')).toEqual([]);
  });

  it('isPrivatePath is true for me and under me/ only, case-sensitive', () => {
    const paths = ['me', 'me/notes.md', 'me/clients/acme', 'meetings', 'Me/notes.md', 'clients/me'];
    expect(paths.filter(domain.isPrivatePath)).toEqual(['me', 'me/notes.md', 'me/clients/acme']);
  });

  it('requireAdmin lets only a person who is a workspace admin through', () => {
    expect(() => requireAdmin(testCaller())).not.toThrow();
    for (const role of ['editor', 'viewer', null] as const) {
      expect(() => requireAdmin(testCaller({ role }))).toThrow(
        expect.objectContaining({ code: 'forbidden' }),
      );
    }
  });

  it('refuses an agent owned by an admin, in requireAdmin and requirePerson', () => {
    const agent = testCaller({ kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() });
    expect(() => requireAdmin(agent)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => requirePerson(agent)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => requirePerson(testCaller({ role: 'viewer' }))).not.toThrow();
  });

  it('enqueueChunk sends one job with ids only, and refuses anything else before sending', async () => {
    const sent: { name: string; data: unknown }[] = [];
    const send = async (name: string, data: unknown) => {
      sent.push({ name, data });
      return 'job';
    };
    const ctx = { queue: { send } } as unknown as Ctx;
    const job = { workspaceId: randomUUID(), ownerKind: 'memory' as const, ownerId: randomUUID() };
    await enqueueChunk(ctx, job);
    await expect(enqueueChunk(ctx, { ...job, ownerId: 'm' })).rejects.toThrow();
    await expect(enqueueChunk(ctx, { ...job, text: 'secret' } as typeof job)).rejects.toThrow();
    expect(sent).toEqual([{ name: QUEUES.chunk, data: job }]);
  });
});
