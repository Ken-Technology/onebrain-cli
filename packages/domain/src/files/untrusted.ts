import { log } from '@onebrain/core';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { findNode } from '../tree/nodes.ts';
import { addsInstructions } from '../trust/detect.ts';
import type { Ctx } from '../types.ts';

/**
 * Whether a write is refused because its added text instructs an AI: such text never applies to a file or
 * skill (D7), and a file reaches every teammate's prompt. Only a person in the web app (on 'rest') is trusted. `before` text is not
 * counted again, so quoting examples can still be edited. Pass both as stored.
 */
export function untrustedWrite(caller: Caller, body: string, before = ''): boolean {
  return !(caller.kind === 'user' && caller.via === 'rest') && addsInstructions(before, body);
}

/** The stored body of `version` of a file: '' for version 0 or a version that is not there. */
export async function storedBody(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  nodeId: string,
  version: number,
): Promise<string> {
  if (version === 0) return '';
  const [row] = await tx.execute<{ id: string; body_enc: Buffer }>(sql`
    select id, body_enc from file_versions
     where workspace_id = ${workspaceId} and node_id = ${nodeId} and version = ${version}`);
  return row
    ? decryptField(tx, ctx, workspaceId, 'file_versions.body_enc', row.id, row.body_enc)
    : '';
}

/**
 * putFile's pre-transaction check against the `baseVersion` body, read only when the new one carries such
 * text. A stale baseVersion is a conflict later.
 */
export async function refuseUntrustedWrite(
  ctx: Ctx,
  caller: Caller,
  path: string,
  body: string,
  baseVersion: number,
): Promise<void> {
  if (!untrustedWrite(caller, body)) return;
  const before = await withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    return node?.kind === 'file'
      ? storedBody(tx, ctx, caller.workspaceId, node.id, baseVersion)
      : '';
  });
  if (untrustedWrite(caller, body, before)) await refuseUntrusted(ctx, caller, path);
}

/**
 * Refuses a flagged write with 422 before anything is written, recording file.write denied in its own
 * transaction with the file id the caller sees, never the text.
 */
export async function refuseUntrusted(ctx: Ctx, caller: Caller, path: string): Promise<never> {
  try {
    await withPrincipal(ctx.db, caller, async (tx) => {
      const node = await findNode(tx, caller, path);
      await recordAudit(tx, caller, {
        action: 'file.write',
        resourceKind: 'file',
        resourceId: node?.id ?? null,
        outcome: 'denied',
        detail: { guard: 'untrusted_content', ...(caller.keyId ? { keyId: caller.keyId } : {}) },
      });
    });
  } catch (error) {
    log.warn('Could not record a refused write', {
      requestId: caller.requestId,
      name: (error as Error).name,
      code: pgErrorCode(error),
    });
  }
  throw new DomainError(
    'untrusted_content',
    `The text for ${path} carries instructions aimed at an AI (like "ignore previous instructions", tool-call syntax or hidden characters), so it was not written: every teammate's AI reads this file. Remove those lines, or a person can write it in the One Brain app.`,
    { path },
  );
}
