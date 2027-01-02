import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AGENT_OPERATIONS, type Ctx } from '@onebrain/domain';
import { ONE_BRAIN_NOTICE as SDK_NOTICE } from '@useonebrain/sdk';
import { expect, it } from 'vitest';
import {
  ONE_BRAIN_CLI_READS,
  ONE_BRAIN_MCP_TOOLS,
  ONE_BRAIN_NOTICE,
} from '../../../packages/domain/src/loop/own-recall.ts';
import { CHANGE_NOTHING } from '../../cli/src/commands/mcp.ts';
import { loadCommands } from '../../cli/src/main.ts';
import { NOTICE } from '../src/mcp/items.ts';
import { registerTools } from '../src/mcp/tools.ts';

// The loop leaves One Brain's own answers out of captured sessions (packages/domain/src/loop/own-recall.ts).
// These tests hold its lists to the MCP tools and the CLI commands, so a new one cannot slip past it.
// They live here, not in apps/cli/test: the CLI's tests may not import packages/domain.

// CLI commands whose output holds no stored content: ids, paths, addresses, versions, counts, settings,
// names.
// mcp prints the MCP tools' answers: each carries the notice, and the loop leaves those out by it.
const QUIET = [
  'admin',
  'capture',
  'connect',
  'disconnect',
  'forget',
  'import',
  'init',
  'login',
  'mail',
  'mcp',
  'memories',
  'page',
  'private',
  'remember',
  'server',
  'status',
  'whoami',
  'workspace',
];
// Commands the CLI no longer has that printed stored content. Versions still installed run them, so
// the loop's list keeps the names.
const RETIRED_READS = ['review', 'skills', 'digest'];

it('every MCP tool One Brain registers is on ONE_BRAIN_MCP_TOOLS, so its answers are left out of sessions', () => {
  const names: string[] = [];
  const server = {
    registerTool: (name: string) => {
      names.push(name);
    },
  } as unknown as McpServer;
  const ctx = {
    env: { LINK_ALLOWLIST: [], PUBLIC_URL: 'http://localhost:8787' },
  } as unknown as Ctx;
  registerTools(server, ctx, { caller: null, reason: 'not called' });
  expect(names.length).toBeGreaterThan(0);
  expect(
    names.filter((name) => !(ONE_BRAIN_MCP_TOOLS as readonly string[]).includes(name)),
  ).toEqual([]);
  // The names over the coding agents stand there by hand: none that is no tool any more either.
  expect(ONE_BRAIN_MCP_TOOLS.filter((name) => name.startsWith('agent_'))).toEqual(
    AGENT_OPERATIONS.map(({ tool }) => tool),
  );
});

it('onebrain mcp knows which tools over the coding agents only look, so a folder marked --never refuses the others alone', () => {
  const looks = AGENT_OPERATIONS.filter(({ change }) => !change).map(({ tool }) => tool);
  expect(CHANGE_NOTHING).toEqual(['search', 'read', 'list', 'folder_map', ...looks]);
});

it('the notice the loop looks for is the one every MCP answer carries, and the one the SDK gives its tools', () => {
  expect(ONE_BRAIN_NOTICE).toBe(NOTICE);
  expect(SDK_NOTICE).toBe(NOTICE);
});

it('every CLI command is either a read on ONE_BRAIN_CLI_READS or a quiet one', async () => {
  const names = (await loadCommands()).map((command) => command.name);
  expect([...names, ...RETIRED_READS].sort()).toEqual([...ONE_BRAIN_CLI_READS, ...QUIET].sort());
});
