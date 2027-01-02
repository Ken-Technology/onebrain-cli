import { createRoute, z } from '@hono/zod-openapi';
import {
  createAgent,
  createKey,
  deleteAgent,
  getAgentWebhook,
  listAgents,
  listAllKeys,
  listKeys,
  removeAgentWebhook,
  resumeKey,
  revokeKey,
  setAgentAddress,
  setAgentAddressHears,
  setAgentWebhook,
  updateAgent,
} from '@onebrain/domain';
import {
  AddressHearsBody,
  AgentKeySchema,
  AgentSchema,
  CreateAgentBody,
  CreatedAgentKeySchema,
  CreateKeyBody,
  FixedAddressBody,
  KeyParams,
  UpdateAgentBody,
  WebhookBody,
  WebhookSchema,
  WorkspaceKeySchema,
} from '../schemas/admin.ts';
import { IdParams, WorkspaceParams } from '../schemas/common.ts';
import { OFF } from './agent-messages.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Agents and their keys. */
export function agentsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agents'),
      operationId: 'listAgents',
      security,
      request: { params: WorkspaceParams },
      responses: { 200: json(z.object({ data: z.array(AgentSchema) }), 'The agents'), ...errors },
    }),
    async (c) => c.json(await listAgents(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agents'),
      operationId: 'createAgent',
      security,
      request: {
        params: WorkspaceParams,
        body: body(CreateAgentBody, 'The agent name and, optionally, the email of its owner'),
      },
      responses: { 201: json(AgentSchema, 'The new agent'), ...errors },
    }),
    async (c) => c.json(await createAgent(ctx, callerOf(c), c.req.valid('json')), 201),
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: ws('/agents/{id}'),
      operationId: 'updateAgent',
      security,
      request: { params: IdParams, body: body(UpdateAgentBody, 'The new description') },
      responses: { 200: json(AgentSchema, 'The agent as changed'), ...errors },
    }),
    async (c) =>
      c.json(
        await updateAgent(ctx, callerOf(c), {
          id: c.req.valid('param').id,
          ...c.req.valid('json'),
        }),
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/agents/{id}'),
      operationId: 'deleteAgent',
      security,
      request: { params: IdParams },
      responses: { 204: { description: 'Deleted' }, ...errors },
    }),
    async (c) => {
      await deleteAgent(ctx, callerOf(c), { id: c.req.valid('param').id });
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/agents/{id}/address'),
      operationId: 'setAgentAddress',
      description: `Gives an agent its fixed address for agent messages, or another one: other agents find it and write to it under that name, also between its calls and before the first, and it sends and takes its messages with nothing but its key or its sign-in. The agent's owner or a workspace admin. 409 for a name that another agent or a member of the workspace has. ${OFF}.`,
      security,
      request: { params: IdParams, body: body(FixedAddressBody, 'The name') },
      responses: { 200: json(AgentSchema, 'The agent with its address'), ...errors },
    }),
    async (c) =>
      c.json(
        await setAgentAddress(ctx, callerOf(c), {
          id: c.req.valid('param').id,
          ...c.req.valid('json'),
        }),
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/agents/{id}/address/hears'),
      operationId: 'setAgentAddressHears',
      description: `Names the workspace agents that an agent's fixed address also hears. While the agent's keys open one folder each, its address is its owner's agents' alone; a workspace agent named here finds it, writes to it and gets its answers too, and the address reads what that agent writes to it. The list replaces the one before. Only the person the address answers for names one: its agent's owner, or for a workspace agent the person picked for it, who has to be a workspace admin. A named agent has no person picked for it, or that same one. An empty list may also come from a workspace admin. 409 for an agent without a fixed address. ${OFF}.`,
      security,
      request: { params: IdParams, body: body(AddressHearsBody, 'The workspace agents') },
      responses: { 200: json(AgentSchema, 'The agent with who its address hears'), ...errors },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const { agents } = c.req.valid('json');
      return c.json(await setAgentAddressHears(ctx, callerOf(c), { id, agents }), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/agents/{id}/address'),
      operationId: 'removeAgentAddress',
      description: `Takes an agent's fixed address away: what waits for it there is not handed out any more, the name is free again, and what was written stays in the log under the address of an agent that has ended. The agent's owner or a workspace admin. ${OFF}.`,
      security,
      request: { params: IdParams },
      responses: { 200: json(AgentSchema, 'The agent without an address'), ...errors },
    }),
    async (c) =>
      c.json(
        await setAgentAddress(ctx, callerOf(c), { id: c.req.valid('param').id, address: null }),
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/agents/{id}/webhook'),
      operationId: 'setAgentWebhook',
      description: `Sets the wake webhook of an agent's fixed address. One Brain then calls that address, with "Authorization: Bearer <key>" and a small JSON body (the message's id and ref, its kind, the sender's address and kind, the workspace), when a message needs the agent: a question, an answer to a question of its own, or anything from the agent that started it, never a note. 2xx means taken; anything else is tried again, and after the last try whoever asked is told. With oneAtATime, the default, the next question is called for when the one before has its answer or after taskMinutes, and whoever asked is told their place. Only a public https address on port 443, checked now and before every call, and no redirect is followed. A webhook whose every call failed for a day switches itself off. Only the person the agent answers for sets it: its owner, or for a team agent the person picked for it, where they may name its address (a workspace admin, where nobody was picked). Any other workspace admin only switches it off, with on false alone (403 for anything else). Never a key. 409 for an agent without a fixed address. ${OFF}.`,
      security,
      request: { params: IdParams, body: body(WebhookBody, 'The webhook') },
      responses: { 200: json(WebhookSchema, 'The webhook, without its key'), ...errors },
    }),
    async (c) =>
      c.json(
        await setAgentWebhook(ctx, callerOf(c), {
          id: c.req.valid('param').id,
          ...c.req.valid('json'),
        }),
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agents/{id}/webhook'),
      operationId: 'getAgentWebhook',
      description: `An agent's wake webhook with its last 20 calls: when, what for, and what the address answered. Never the key. Whoever may set it reads where it calls (url); a workspace admin who is not the person the agent answers for reads the rest, without url. 404 for an agent that has none. ${OFF}.`,
      security,
      request: { params: IdParams },
      responses: { 200: json(WebhookSchema, 'The webhook, without its key'), ...errors },
    }),
    async (c) =>
      c.json(await getAgentWebhook(ctx, callerOf(c), { id: c.req.valid('param').id }), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/agents/{id}/webhook'),
      operationId: 'removeAgentWebhook',
      description: `Takes an agent's wake webhook away, with its key. Questions that waited for their turn are not called for any more, and whoever asked is told. Whoever may set it, or a workspace admin. ${OFF}.`,
      security,
      request: { params: IdParams },
      responses: { 204: { description: 'Removed' }, ...errors },
    }),
    async (c) => {
      await removeAgentWebhook(ctx, callerOf(c), { id: c.req.valid('param').id });
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agents/{id}/keys'),
      operationId: 'listKeys',
      security,
      request: { params: IdParams },
      responses: {
        200: json(z.object({ data: z.array(AgentKeySchema) }), 'The keys of the agent'),
        ...errors,
      },
    }),
    async (c) =>
      c.json(await listKeys(ctx, callerOf(c), { agentId: c.req.valid('param').id }), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agents/{id}/keys'),
      operationId: 'createKey',
      security,
      request: {
        params: IdParams,
        body: body(CreateKeyBody, 'Scopes, an optional path prefix and expiry'),
      },
      responses: {
        201: json(CreatedAgentKeySchema, 'The key. The secret is shown this once.'),
        ...errors,
      },
    }),
    async (c) =>
      c.json(
        await createKey(ctx, callerOf(c), {
          agentId: c.req.valid('param').id,
          ...c.req.valid('json'),
        }),
        201,
      ),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/agents/{id}/keys/{keyId}'),
      operationId: 'revokeKey',
      security,
      request: { params: KeyParams },
      responses: { 204: { description: 'Revoked' }, ...errors },
    }),
    async (c) => {
      const { id, keyId } = c.req.valid('param');
      await revokeKey(ctx, callerOf(c), { agentId: id, keyId });
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agents/{id}/keys/{keyId}/resume'),
      operationId: 'resumeKey',
      security,
      request: { params: KeyParams },
      responses: { 200: json(AgentKeySchema, 'The key, no longer paused'), ...errors },
    }),
    async (c) => {
      const { id, keyId } = c.req.valid('param');
      return c.json(await resumeKey(ctx, callerOf(c), { agentId: id, keyId }), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/keys'),
      operationId: 'listAllKeys',
      security,
      request: { params: WorkspaceParams },
      responses: {
        200: json(
          z.object({ data: z.array(WorkspaceKeySchema) }),
          'Every key the caller may see, each with its agent',
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listAllKeys(ctx, callerOf(c)), 200),
  );

  return router;
}
