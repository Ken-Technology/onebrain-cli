import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { captureFolderOf } from '../sources/create.ts';
import type { CaptureSessions, Ctx } from '../types.ts';

export type CaptureConfig = {
  captureFolder: string | null;
  /** Whether the caller may send sessions at all: a key without remember may not, nor a paused one. */
  takesSessions: boolean;
  /** The folder the caller's key is limited to: a session that lands elsewhere is refused, a private one too. */
  onlyIn: string | null;
  sourceMaxBytes: number;
  transcription: boolean;
  captureSessions: CaptureSessions;
  captureQuietMinutes: number | null;
};

/**
 * GET capture/config: what the One Brain app for Mac and the command read before they capture.
 * captureSessions and captureQuietMinutes are the team's own choice, the same for every caller
 * (updateWorkspace); a command from before DEV-34294 ignores them. captureFolder is
 * where a session this caller sends with no folder lands, decided as POST sources decides it
 * (captureFolderOf), so a caller who cannot see or write the capture folder gets null, the reply
 * of a workspace that has none. takesSessions and onlyIn say what POST sources would refuse of this
 * caller's own key, and nothing of the workspace. A key without read that may send a session gets
 * this answer too, on the terms of POST sources: the machine that sends goes by these settings.
 */
export async function getCaptureConfig(ctx: Ctx, caller: Caller): Promise<CaptureConfig> {
  const onlySends = caller.scopes.includes('remember') && !caller.scopes.includes('read');
  requireScope(caller, onlySends ? 'remember' : 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    let captureFolder: string | null = null;
    try {
      captureFolder = (await captureFolderOf(tx, caller))?.path ?? null;
    } catch (error) {
      // A key limited to another path: its sessions never land in the capture folder.
      if (!(error instanceof DomainError && error.code === 'insufficient_scope')) throw error;
    }
    const [set] = await tx.execute<
      Pick<CaptureConfig, 'captureSessions' | 'captureQuietMinutes'>
    >(sql`
      select coalesce(capture_sessions, 'person') as "captureSessions",
             capture_quiet_minutes as "captureQuietMinutes"
        from workspaces where id = ${caller.workspaceId}`);
    await recordAudit(tx, caller, {
      action: 'capture.config.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
    });
    return {
      captureFolder,
      // As requireScope decides it: a paused key still reads, so it gets this far.
      takesSessions: caller.scopes.includes('remember') && caller.keyPausedAt === undefined,
      onlyIn: caller.pathPrefix || null,
      sourceMaxBytes: ctx.env.SOURCE_MAX_BYTES,
      transcription: ctx.env.DEEPGRAM_API_KEY !== undefined,
      captureSessions: set?.captureSessions ?? 'person',
      captureQuietMinutes: set?.captureQuietMinutes ?? null,
    };
  });
}
