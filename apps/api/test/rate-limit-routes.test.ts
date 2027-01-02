import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AGENT_OPERATIONS, type Ctx } from '@onebrain/domain';
import { describe, expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { registerTools } from '../src/mcp/tools.ts';
import {
  ADDRESS_LIMITED_ROUTES,
  LIMITED_ROUTES,
  LIMITED_TOOLS,
  routeKey,
} from '../src/rate-limit.ts';
import { testApp } from './helpers.ts';

/**
 * Every operation that is not a GET and is not counted, with why. A key is 'METHOD route' as
 * routeKey writes it. A key that ends in / is a route prefix: it covers that route and everything
 * under it, whatever the method, so a later route there changes nothing in this file.
 */
const UNLIMITED_ROUTES: Record<string, string> = {
  'PUT /v1/me/workspace': 'sign-in: picks the current workspace, holds no workspace content',
  'PATCH /v1/me': "profile: the caller's own name, title and time zone",
  'POST /v1/organizations': 'admin: a platform admin creates an organization',
  'POST /v1/organizations/{organization}/workspaces': 'admin: creates a workspace',
  'PATCH /v1/workspaces/{workspace}': 'admin: changes the workspace',
  'DELETE /v1/workspaces/{workspace}': 'admin: deletes the workspace',
  'POST members': 'admin: adds a member',
  'DELETE members/{principalId}': 'admin: removes a member',
  'PATCH members/{principalId}': "admin: changes a member's role",
  'PUT members/{principalId}/address':
    "admin: a member or a workspace admin sets the member's fixed address for agent messages",
  'DELETE members/{principalId}/address':
    "admin: a member or a workspace admin removes the member's fixed address",
  'PUT members/{principalId}/webhook':
    "admin: the person an address answers for, or a workspace admin, sets the address's wake webhook",
  'DELETE members/{principalId}/webhook':
    "admin: the same people take the address's wake webhook away",
  'POST leave': 'membership: the caller leaves the workspace',
  'POST groups': 'admin: creates a group',
  'DELETE groups/{id}': 'admin: deletes a group',
  'PATCH groups/{id}': 'admin: renames a group',
  'POST groups/{id}/members': 'admin: adds a group member',
  'DELETE groups/{id}/members/{principalId}': 'admin: removes a group member',
  'PUT grants': 'admin: a folder manager or a workspace admin gives access',
  'DELETE grants': 'admin: a folder manager or a workspace admin removes access',
  'PUT reviewers': 'admin: a folder manager sets who reviews a folder',
  'DELETE reviewers': 'admin: a folder manager sets who reviews a folder',
  'POST key/revoke': 'admin: revokes the workspace key',
  'PUT settings/embeddings': 'settings: a workspace admin chooses the embeddings endpoint',
  'PUT folder-map': 'settings: a workspace admin sets where new memories are filed',
  'POST folder-map/refresh': 'settings: a workspace admin asks for the map to be tuned again',
  'POST access-rules': 'admin: a workspace admin writes an access rule',
  'access-rules/': 'admin: a workspace admin changes, tries, switches on or removes an access rule',
  'agents/':
    "admin: agents and their keys are managed by an admin or the agent's owner, the resume route of AMEM-103 included",
  'agent-pools/':
    "admin: a pool is changed by the owner of its agents or a workspace admin, as an agent's address is (DEV-34831)",
  'loop/': 'admin only',
  'POST erasure': 'admin: a workspace admin erases a person',
  'PUT agent-sessions': 'agent messages: a session says it is there, many times an hour',
  'POST agent-messages': 'agent messages: no cap on how many an agent sends (DEV-33588)',
  'POST agent-messages/received': 'agent messages: a session says what arrived',
  'POST agent-files': 'agent messages: a session says which file it changed, after each edit',
  'PUT agent-board/talks/{talk}/mark':
    "agent messages: a person's own marks on a talk, one for each they open",
  'POST agent-board/search':
    'agent messages: a person searches past messages while they type, and it reads only',
  'POST agent-board/talks/{talk}/answer':
    "agent messages: a person's answer is a message, and messages are not limited (DEV-33588)",
  'POST /v1/device': 'sign-in: a person makes a key for a machine of theirs, never an agent',
  'POST /v1/device/page':
    "sign-in: a person's machine asks for a link to the page To decide, never a team agent",
  'DELETE /v1/device': 'sign-out: the device key that calls it ends itself',
  'POST /v1/session/revoke':
    "sign-out: from the web app's own page only, and a refused sign-out would leave the session live",
};

for (const { op, change } of AGENT_OPERATIONS) {
  if (!change) {
    UNLIMITED_ROUTES[`POST coding-agents/${op}`] =
      'reads only: a look at the coding agents, a POST because its input is an object (AMEM-161)';
  }
}

/** Every MCP tool that is not counted, with why. A new tool goes here or in LIMITED_TOOLS. */
const UNLIMITED_TOOLS: Record<string, string> = {
  read: 'reads only: a file, a skill folder or a memory',
  list: "reads only: a folder's children or the skills",
  folder_map: "reads only: the workspace's folder map",
  message: 'agent messages: no cap on how many an agent sends (DEV-33588)',
};
for (const { tool, change } of AGENT_OPERATIONS) {
  if (!change) UNLIMITED_TOOLS[tool] = 'reads only: a look at the coding agents (AMEM-161)';
}

/**
 * The names of the tools the server registers. Not those tools/list answers: it leaves out write,
 * which still runs when called by name. No database is reached.
 */
function toolNames(): string[] {
  const names: string[] = [];
  const server = { registerTool: (name: string) => names.push(name) } as unknown as McpServer;
  const ctx = {
    env: { LINK_ALLOWLIST: [], PUBLIC_URL: 'http://localhost:8787' },
  } as unknown as Ctx;
  registerTools(server, ctx, { caller: null, reason: 'not called' });
  return names;
}

type Operation = { key: string; responses: Record<string, unknown> };
const doc = testApp().getOpenAPI31Document(openApiInfo);
const operations: Operation[] = Object.entries(doc.paths ?? {}).flatMap(([path, item]) =>
  (['put', 'post', 'patch', 'delete'] as const).flatMap((method) => {
    const op = (item as Record<string, { responses?: Record<string, unknown> } | undefined>)[
      method
    ];
    return op ? [{ key: routeKey(method, path), responses: op.responses ?? {} }] : [];
  }),
);
const unlimited = (key: string) =>
  Object.keys(UNLIMITED_ROUTES).some((entry) => {
    if (!entry.endsWith('/')) return entry === key;
    const route = key.slice(key.indexOf(' ') + 1);
    return route === entry.slice(0, -1) || route.startsWith(entry);
  });

describe('which routes are limited', () => {
  it('counts exactly the writes and the search the spec names', () => {
    expect(LIMITED_ROUTES).toEqual({
      'PUT files': 'write',
      'POST files/restore': 'write',
      'POST memories': 'write',
      'POST memories/{id}/forget': 'write',
      'POST sources': 'write',
      'DELETE sources/{id}': 'write',
      'POST folders': 'write',
      'PATCH folders': 'write',
      'DELETE nodes': 'write',
      'POST nodes/move': 'write',
      'POST deleted/restore': 'write',
      'PUT files/original': 'write',
      'PATCH nodes/meta': 'write',
      'POST nodes/reviewed': 'write',
      'POST memories/{id}/accept': 'write',
      'POST memories/{id}/reject': 'write',
      'PUT skills/{name}/files': 'write',
      'POST skills/{name}/releases/{version}/restore': 'write',
      'POST improvements/{id}/accept': 'write',
      'POST improvements/{id}/dismiss': 'write',
      'POST search': 'search',
      'POST transcription/token': 'write',
      'POST memories/{id}/restore': 'write',
      'POST feedback': 'write',
      'DELETE sources': 'write',
      'POST memories/move': 'write',
      'POST memories/archive': 'write',
      'PUT memories/{id}/access': 'write',
      ...Object.fromEntries(
        `file_add create subagent send waiting skill_invoke command_run answer page_answer_stage page_answer_send keys
         interrupt close stop resume configure fork handoff seen settle server_manage account_manage limits webhooks`
          .split(/\s+/)
          .map((op) => [`POST coding-agents/${op}`, 'write']),
      ),
    });
  });

  it('puts every operation that is not a GET in LIMITED_ROUTES, ADDRESS_LIMITED_ROUTES or UNLIMITED_ROUTES, in one only', () => {
    const byAddress = new Set<string>(ADDRESS_LIMITED_ROUTES);
    const neither = operations
      .filter((op) => !(op.key in LIMITED_ROUTES) && !byAddress.has(op.key) && !unlimited(op.key))
      .map((op) => op.key);
    expect(neither).toEqual([]);
    expect(Object.keys(LIMITED_ROUTES).filter(unlimited)).toEqual([]);
    expect(ADDRESS_LIMITED_ROUTES.filter((key) => unlimited(key) || key in LIMITED_ROUTES)).toEqual(
      [],
    );
  });

  it("counts the web app's session start and exchange, and join, per client address, each declaring its 429, and never sign-out", () => {
    expect([...ADDRESS_LIMITED_ROUTES]).toEqual([
      'POST /v1/session',
      'POST /v1/session/exchange',
      'POST /v1/join',
    ]);
    const declared = operations.filter((op) => op.responses['429']).map((op) => op.key);
    expect(declared).toEqual(expect.arrayContaining([...ADDRESS_LIMITED_ROUTES]));
    expect(operations.map((op) => op.key)).toContain('POST /v1/session/revoke');
    expect(declared).not.toContain('POST /v1/session/revoke');
  });

  it('names in LIMITED_ROUTES only operations the API has', () => {
    const keys = new Set(operations.map((op) => op.key));
    expect(Object.keys(LIMITED_ROUTES).filter((key) => !keys.has(key))).toEqual([]);
  });

  it('declares the 429 on every counted operation, and the 413 on PUT files, accept and POST sources', () => {
    const counted = operations.filter((op) => op.key in LIMITED_ROUTES);
    expect(counted.filter((op) => !op.responses['429']).map((op) => op.key)).toEqual([]);
    const capped = operations.filter((op) => op.responses['413']).map((op) => op.key);
    expect(capped).toEqual(
      expect.arrayContaining([
        'PUT files',
        'PUT files/original',
        'POST improvements/{id}/accept',
        'POST sources',
      ]),
    );
  });

  it('puts every MCP tool in LIMITED_TOOLS or UNLIMITED_TOOLS, never in both, and names no tool the server lacks', () => {
    const names = toolNames();
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !(name in LIMITED_TOOLS) && !(name in UNLIMITED_TOOLS))).toEqual(
      [],
    );
    expect(Object.keys(LIMITED_TOOLS).filter((name) => name in UNLIMITED_TOOLS)).toEqual([]);
    const listed = [...Object.keys(LIMITED_TOOLS), ...Object.keys(UNLIMITED_TOOLS)];
    expect(listed.filter((name) => !names.includes(name))).toEqual([]);
    for (const [name, reason] of Object.entries(UNLIMITED_TOOLS)) {
      expect(reason.trim(), name).not.toBe('');
    }
  });

  it('lets PUT files and accept carry a body up to the 8,000,000 ceiling', () => {
    const schemas = doc.components?.schemas as Record<
      string,
      { properties: Record<string, { maxLength?: number }> }
    >;
    expect(schemas.PutFileBody?.properties.body?.maxLength).toBe(8_000_000);
    expect(schemas.AcceptImprovementBody?.properties.body?.maxLength).toBe(8_000_000);
  });
});
