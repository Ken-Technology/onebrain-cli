import { OpenAPIHono, z } from '@hono/zod-openapi';
import { type Caller, withPrincipal } from '@onebrain/db';
import {
  assertKeyActive,
  type authenticate,
  type Ctx,
  DomainError,
  type FOLLOW_WAITS,
  type UserSession,
} from '@onebrain/domain';
import type { Context } from 'hono';
import type { Away, BodyBudget, NextSlot } from '../gate.ts';
import { ErrorSchema } from '../schemas/common.ts';
import type { OpenLines } from './agent-messages-line.ts';

export type Authenticate = typeof authenticate;
// The overrides are for tests: bodyTimeouts scales down readBodyFirst's deadline (gate.ts), and
// bodyBudget stands in for the one API_MAX_BODY_BYTES_IN_FLIGHT sizes, so a test can watch it.
// messageLines does both for the open lines of agent messages (agent-messages-line.ts), and
// agentStreams makes the waits of a coding agent's stream short (coding-agents-stream.ts).
export type AppDeps = {
  ctx: Ctx;
  authenticate?: Authenticate;
  bodyTimeouts?: { firstBytesMs: number };
  bodyBudget?: BodyBudget;
  messageLines?: { beatMs?: number; seenMs?: number; open?: OpenLines };
  agentStreams?: { beatMs?: number; checkMs?: number; waits?: typeof FOLLOW_WAITS };
};
// turnedAway: set by the gate and readBodyFirst (gate.ts) on a request they answered 503 busy,
// 408 or 499 without running, each with its own line. nextSlot and away: set by the gate on one it
// let in. awayMs: how long that one waited for another server (Away), which is no slowness of ours.
export type AppEnv = {
  Variables: {
    who: Caller | UserSession;
    turnedAway: 'busy' | 'gone' | 'late';
    nextSlot: NextSlot;
    away: Away;
    awayMs?: number;
  };
};

export const fail = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, ...extra },
});

/** Every router is built here, so a request that fails its schema gets the same 400 everywhere. */
export const newRouter = () =>
  new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(fail('invalid_request', z.prettifyError(result.error)), 400);
      }
    },
  });

export const security = [{ bearer: [] }];
export const ws = <P extends string = ''>(path?: P) =>
  `/v1/workspaces/{workspace}${(path ?? '') as P}` as const;
export const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
export const body = <T extends z.ZodType>(schema: T, description: string) => ({
  required: true,
  ...json(schema, description),
});
const error = (description: string) => json(ErrorSchema, description);
const retryAfter = (example: string) =>
  z.object({
    'Retry-After': z.string().openapi({ description: 'Seconds to wait', example }),
  });
export const errors = {
  400: error('The request is not valid'),
  401: error('Missing or bad token'),
  403: error('The caller may not do this'),
  404: error('Not found, or not visible to the caller'),
  423: error('The workspace key is revoked'),
  // A deadlock or a serialization failure (busyError), or no slot free in the API for 5 s
  // (gate.ts): nothing was changed, so send it again.
  503: {
    ...error(
      'The database was busy with another change, or the server with other requests (busy); nothing was changed, send the request again after Retry-After',
    ),
    headers: retryAfter('2'),
  },
};
export const conflict = {
  409: error('Stale baseVersion; error.currentVersion has the current one'),
};
/** A file write refused for instructions aimed at an AI (files/untrusted.ts, S-tier D43). */
export const untrusted = {
  422: error(
    'The text carries instructions aimed at an AI and the writer is not a person in the web app (an agent key, an MCP client, the CLI or another token): nothing was written (untrusted_content; error.path)',
  ),
};
export const tooLarge = {
  413: error(
    'The file is over the largest this server stores (file_too_large; error.sizeBytes, error.maxBytes), or the request body is over 16 MB (payload_too_large)',
  ),
};
export const sourceTooLarge = {
  413: error(
    'The source is over the largest this server stores (source_too_large; error.sizeBytes, error.maxBytes), or the request body is over 16 MB (payload_too_large)',
  ),
};
export const limited = {
  429: {
    ...error(
      'The key is over its limit of writes or searches a minute (too_many_requests; error.kind, error.limit, error.retryAfterSeconds); try again after Retry-After',
    ),
    headers: retryAfter('42'),
  },
};
/** The routes counted per client address (rate-limit.ts, ADDRESS_LIMITED_ROUTES). */
export const limitedByAddress = {
  429: {
    ...error(
      'Too many requests to this route from one address in a minute (too_many_requests; error.limit, error.retryAfterSeconds); try again after Retry-After',
    ),
    headers: retryAfter('42'),
  },
};

/** The caller of a workspace route. A token that resolved to no workspace sees none. */
export function callerOf(c: Context<AppEnv>): Caller {
  const who = c.get('who');
  if (!('workspaceId' in who)) {
    throw new DomainError('not_found', 'No such workspace');
  }
  return who;
}

/**
 * The caller of a content route whose domain function never touches the workspace key (creating,
 * changing, moving or deleting folders and nodes), once the key is checked: after a revoke these
 * answer 423 like every other content route. Every other content function checks the key itself.
 */
export async function keyCheckedCaller(ctx: Ctx, c: Context<AppEnv>): Promise<Caller> {
  const caller = callerOf(c);
  await withPrincipal(ctx.db, caller, (tx) => assertKeyActive(tx, caller.workspaceId));
  return caller;
}
