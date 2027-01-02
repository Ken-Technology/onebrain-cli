import type { Caller } from '@onebrain/db';
import { authenticate, currentWorkspaceSlug, DomainError } from '@onebrain/domain';
import type { Away, NextSlot } from '../gate.ts';
import type { AppDeps } from '../routes/shared.ts';

/**
 * The caller every tool runs as, or why there is none (the person has no current workspace).
 * `nextSlot` is the request's way back in line, for a tool call that does the work of several
 * (batch.ts), `away` runs what waits for another server without the request's slot, and `chat` is the
 * chat of a coding agent that the request says it comes from (agent-tools.ts). `signal` aborts once
 * its client has left, for a tool whose work then ends.
 */
export type McpAccess = {
  nextSlot?: NextSlot;
  away?: Away;
  chat?: string | null;
  signal?: AbortSignal;
} & ({ caller: Caller } | { caller: null; reason: string });

/** What a person with no current workspace is told; `retry` is what to do once they chose one. */
export const noWorkspace = (retry: string) =>
  `No current workspace. Run \`onebrain workspace use <slug>\` to choose one, then ${retry}.`;

const NO_WORKSPACE = noWorkspace('call this tool again');

/** An agent key's workspace, or a person's current workspace. Throws when sign-in refuses the token. */
export async function resolveMcpAccess(deps: AppDeps, bearer: string): Promise<McpAccess> {
  const { ctx } = deps;
  const resolve = deps.authenticate ?? authenticate;
  const first = await resolve(ctx, bearer, null, 'mcp');
  if ('workspaceId' in first) {
    return { caller: first };
  }
  const slug = await currentWorkspaceSlug(ctx, first);
  if (slug === null) {
    return { caller: null, reason: NO_WORKSPACE };
  }
  try {
    const caller = await resolve(ctx, bearer, slug, 'mcp');
    return 'workspaceId' in caller ? { caller } : { caller: null, reason: NO_WORKSPACE };
  } catch (error) {
    // They left the workspace between the two lookups.
    if (error instanceof DomainError && error.code === 'not_found') {
      return { caller: null, reason: NO_WORKSPACE };
    }
    throw error;
  }
}
