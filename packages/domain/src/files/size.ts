import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';

/** Bytes of a body as UTF-8: what file_versions.size_bytes stores and FILE_MAX_BYTES caps. */
export function byteSize(body: string): number {
  return Buffer.byteLength(body, 'utf8');
}

/**
 * Refuses a file body over FILE_MAX_BYTES: 413 file_too_large with both sizes. Bytes of the body
 * as UTF-8, as sent, before redaction. putFile calls it before it redacts the body, and
 * acceptImprovement when a reviewer sends an edited body; MCP write goes through putFile. The
 * loop's own writes do not come through either and are not capped.
 */
export function assertFileSize(ctx: Pick<Ctx, 'env'>, body: string): void {
  const sizeBytes = byteSize(body);
  const maxBytes = ctx.env.FILE_MAX_BYTES;
  if (sizeBytes > maxBytes) {
    throw new DomainError(
      'file_too_large',
      `The file is ${sizeBytes} bytes. The largest file this server stores is ${maxBytes} bytes.`,
      { sizeBytes, maxBytes },
    );
  }
}
