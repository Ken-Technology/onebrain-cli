import type { Caller } from '@onebrain/db';
import type { Brief } from '../types.ts';

/** D18: a brief is kept 10 minutes per caller and scope. */
export const BRIEF_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 1_000;

/**
 * In this API process only. It holds decrypted text, so it is never written anywhere and never
 * logged; a hit is still served inside the caller's transaction (getBrief), which checks the
 * workspace key first and records the audit event.
 */
const kept = new Map<string, { brief: Brief; until: number }>();

/** One entry per workspace, principal, key, path prefix, scope (any order) and budget. */
export function briefKey(caller: Caller, scope: string[], budget: number): string {
  return JSON.stringify([
    caller.workspaceId,
    caller.principalId,
    caller.keyId ?? '',
    caller.pathPrefix ?? '',
    [...scope].sort(),
    budget,
  ]);
}

export function cachedBrief(key: string, now: number): Brief | null {
  const hit = kept.get(key);
  if (!hit) return null;
  if (now >= hit.until) {
    kept.delete(key);
    return null;
  }
  return hit.brief;
}

export function keepBrief(key: string, brief: Brief, now: number): void {
  kept.delete(key);
  kept.set(key, { brief, until: now + BRIEF_TTL_MS });
  // A Map keeps insertion order: the first key is the oldest.
  while (kept.size > MAX_ENTRIES) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
}

/** Tests only. */
export function clearBriefCache(): void {
  kept.clear();
}
