import { log } from '@onebrain/core';
import { type Caller, withPrincipal } from '@onebrain/db';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';

export type TranscriptionToken = { token: string; expiresAt: string; listenUrl: string };

/** How long a token lives at most, in seconds: one recorded call's upload and transcription. */
export const TRANSCRIPTION_TOKEN_SECONDS = 600;
const GRANT_TIMEOUT_MS = 10_000;
/** Prerecorded, one channel per side of the call (0 the microphone, 1 the call), speakers told apart. */
const LISTEN_QUERY =
  'model=nova-3&multichannel=true&diarize_model=latest&smart_format=true&detect_language=true';

const unavailable = () =>
  new DomainError('busy', 'Transcription is not available right now. Try again in a minute.');

/**
 * POST transcription/token: a Deepgram token that lives at most 600 seconds, for one prerecorded
 * transcription the One Brain app sends straight to Deepgram. A person in the workspace only;
 * 404 when this server has no DEEPGRAM_API_KEY; 503 busy when Deepgram does not give one. Neither
 * the key nor the token is ever logged.
 */
export async function createTranscriptionToken(
  ctx: Ctx,
  caller: Caller,
): Promise<TranscriptionToken> {
  requireScope(caller, 'remember');
  requirePerson(caller);
  const key = ctx.env.DEEPGRAM_API_KEY;
  if (key === undefined) {
    throw new DomainError('not_found', 'Transcription is not set up on this server');
  }
  const base = ctx.env.DEEPGRAM_URL.replace(/(?<!\/)\/+$/, '');
  const askedAt = Date.now(); // read before the request: expiresAt is never after Deepgram's
  const { token, seconds } = await grant(base, key);
  // Its own short transaction, after Deepgram answered: none is held open across the call.
  await withPrincipal(ctx.db, caller, (tx) =>
    recordAudit(tx, caller, {
      action: 'transcription.token',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { ttlSeconds: seconds },
    }),
  );
  return {
    token,
    expiresAt: new Date(askedAt + seconds * 1000).toISOString(),
    listenUrl: `${base}/v1/listen?${LISTEN_QUERY}`,
  };
}

/** One POST /v1/auth/grant. Every failure is busy; a log line carries a status or an error name only. */
async function grant(base: string, key: string): Promise<{ token: string; seconds: number }> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${base}/v1/auth/grant`, {
      method: 'POST',
      headers: { authorization: `Token ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl_seconds: TRANSCRIPTION_TOKEN_SECONDS }),
      redirect: 'error',
      signal: AbortSignal.timeout(GRANT_TIMEOUT_MS),
    });
    if (response.status === 200) {
      body = await response.json();
    } else {
      await response.body?.cancel();
    }
  } catch (error) {
    log.warn('Deepgram did not answer the token request', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    throw unavailable();
  }
  if (response.status !== 200) {
    const fields = { status: response.status };
    if (response.status === 401 || response.status === 403) {
      log.error(
        'Deepgram refused DEEPGRAM_API_KEY: it needs the Member role or higher on its project',
        fields,
      );
    } else {
      log.warn('Deepgram refused the token request', fields);
    }
    throw unavailable();
  }
  const answer = (body ?? {}) as { access_token?: unknown; expires_in?: unknown };
  if (typeof answer.access_token !== 'string' || answer.access_token === '') {
    log.warn('Deepgram answered the token request without a token');
    throw unavailable();
  }
  const granted = answer.expires_in;
  const seconds =
    typeof granted === 'number' && granted > 0
      ? Math.min(granted, TRANSCRIPTION_TOKEN_SECONDS)
      : TRANSCRIPTION_TOKEN_SECONDS;
  return { token: answer.access_token, seconds };
}
