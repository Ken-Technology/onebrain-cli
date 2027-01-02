import { log } from '@onebrain/core';
import type { Ctx, SaveVector } from '../types.ts';
import { DEDUPE_ON } from './dedupe.ts';
import { FORGOTTEN_CHECK_ON } from './forgotten-check.ts';
import { KNOWN_IN_FILE_ON } from './precision.ts';

/** Whether a filled check needs a save's vector. Each check's task sets its own flag. */
export function vectorNeeded(): boolean {
  return KNOWN_IN_FILE_ON || DEDUPE_ON || FORGOTTEN_CHECK_ON;
}

/**
 * The vector of a save, embedded as a document like the stored memories it is compared with, or
 * null: when no check needs it (a save then costs what it did), or when the embedder gives none.
 * Called before the transaction: the embedder may take seconds.
 */
export async function embedForSave(
  ctx: Ctx,
  workspaceId: string,
  text: string,
  needed: boolean = vectorNeeded(),
): Promise<SaveVector | null> {
  if (!needed) return null;
  try {
    return (await ctx.embed(text, 'document', workspaceId)) ?? null;
  } catch (error) {
    // Never the text in the log. With no vector the forgotten check matches the save's dedupe key
    // alone (checkForgotten), and remember's exact key still finds a live repeat; a check that
    // compares vectors compares nothing.
    log.warn('A save could not be embedded', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}
