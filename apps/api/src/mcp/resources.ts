import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { log } from '@onebrain/core';
import {
  busyError,
  type Ctx,
  DomainError,
  fromDatabaseError,
  getBrief,
  isDatabaseAway,
  pgErrorCode,
  recordDenied,
} from '@onebrain/domain';
import { type McpAccess, noWorkspace } from './caller.ts';
import { allowedHosts, cleanDeep } from './clean.ts';

export const BRIEF_URI = 'onebrain://brief';

/**
 * MCP resources, registered beside the tools (never inside registerTools: a test calls that
 * with a server that has only registerTool). onebrain://brief is GET context with the default
 * budget and no scope, read as the caller (D18). Like a tool call through answer(): no current
 * workspace refuses, links outside the allowed hosts are cleaned, forbidden and
 * insufficient_scope are recorded as access.denied, a busy database and a row-level security
 * refusal answer their codes, and an unknown error's message never leaves.
 */
export function registerResources(server: McpServer, ctx: Ctx, access: McpAccess): void {
  const hosts = allowedHosts(ctx.env.LINK_ALLOWLIST, ctx.env.PUBLIC_URL);
  server.registerResource(
    'brief',
    BRIEF_URI,
    {
      title: 'One Brain brief',
      description:
        'What to know before you start: recent decisions, the knowledge you can rely on, files overdue for review and the skill index, from what you may read.',
      mimeType: 'text/plain',
    },
    async (uri) => {
      if (access.caller === null) {
        throw new McpError(ErrorCode.InvalidRequest, noWorkspace(`read ${BRIEF_URI} again`));
      }
      const caller = access.caller;
      try {
        const brief = await getBrief(ctx, caller, {});
        return {
          contents: [{ uri: uri.href, mimeType: 'text/plain', text: cleanDeep(brief.text, hosts) }],
        };
      } catch (error) {
        const known =
          error instanceof DomainError ? error : (busyError(error) ?? fromDatabaseError(error));
        if (known) {
          if (isDatabaseAway(error)) {
            log.error('MCP resource could not reach the database', {
              requestId: caller.requestId,
              code: pgErrorCode(error),
            });
          }
          if (known.code === 'forbidden' || known.code === 'insufficient_scope') {
            await recordDenied(ctx.db, caller, {
              method: 'resources/read',
              route: BRIEF_URI,
              code: known.code,
            });
          }
          throw new McpError(ErrorCode.InvalidRequest, `${known.code}: ${known.message}`);
        }
        // Never the error's own message: a database error's holds the query's parameters.
        log.error('MCP resource failed', {
          requestId: caller.requestId,
          name: (error as Error).name,
          code: pgErrorCode(error),
        });
        throw new McpError(ErrorCode.InternalError, 'Something went wrong');
      }
    },
  );
}
