import { createRoute, z } from '@hono/zod-openapi';
import {
  addMember,
  getMemberWebhook,
  leaveWorkspace,
  listMembers,
  removeMember,
  removeMemberWebhook,
  setMemberAddress,
  setMemberWebhook,
  updateMember,
} from '@onebrain/domain';
import {
  AddMemberBody,
  FixedAddressBody,
  ListMembersQuery,
  MemberParams,
  MemberSchema,
  UpdateMemberBody,
  WebhookBody,
  WebhookSchema,
} from '../schemas/admin.ts';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import { OFF } from './agent-messages.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Members of a workspace. */
export function membersRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/members'),
      operationId: 'listMembers',
      security,
      request: { params: WorkspaceParams, query: ListMembersQuery },
      responses: {
        200: json(z.object({ data: z.array(MemberSchema) }), 'The members'),
        ...errors,
      },
    }),
    async (c) => c.json(await listMembers(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/members'),
      operationId: 'addMember',
      security,
      request: {
        params: WorkspaceParams,
        body: body(AddMemberBody, 'The person to add and their role'),
      },
      responses: { 201: json(MemberSchema, 'The new member'), ...errors },
    }),
    async (c) => c.json(await addMember(ctx, callerOf(c), c.req.valid('json')), 201),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/members/{principalId}'),
      operationId: 'removeMember',
      security,
      request: { params: MemberParams },
      responses: { 204: { description: 'Removed' }, ...errors },
    }),
    async (c) => {
      await removeMember(ctx, callerOf(c), { principalId: c.req.valid('param').principalId });
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: ws('/members/{principalId}'),
      operationId: 'updateMember',
      security,
      request: { params: MemberParams, body: body(UpdateMemberBody, 'The new role') },
      responses: {
        200: json(MemberSchema, 'The member with the new role'),
        ...errors,
        409: json(ErrorSchema, 'The last admin keeps the role (conflict)'),
      },
    }),
    async (c) => {
      const input = { principalId: c.req.valid('param').principalId, ...c.req.valid('json') };
      return c.json(await updateMember(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/members/{principalId}/address'),
      operationId: 'setMemberAddress',
      description: `Gives a member their fixed address for agent messages, or another one. It is the address of the clients that are signed in as them and have no hooks, such as an OAuth sign-in at /mcp on a server where an issuer signs people in: other agents find it and write to it under that name, also between calls and before the first, and such a client sends from it and takes what waits there. One for a person: an agent of theirs has its own (PUT agents/{id}/address). The member themselves or a workspace admin. 409 for a name that an agent or another member of the workspace has. ${OFF}.`,
      security,
      request: { params: MemberParams, body: body(FixedAddressBody, 'The name') },
      responses: { 200: json(MemberSchema, 'The member with their address'), ...errors },
    }),
    async (c) => {
      const input = { principalId: c.req.valid('param').principalId, ...c.req.valid('json') };
      return c.json(await setMemberAddress(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/members/{principalId}/address'),
      operationId: 'removeMemberAddress',
      description: `Takes a member's fixed address away: what waits there is not handed out any more, the name is free again, and what was written stays in the log under the address of an agent that has ended. The member themselves or a workspace admin. ${OFF}.`,
      security,
      request: { params: MemberParams },
      responses: { 200: json(MemberSchema, 'The member without an address'), ...errors },
    }),
    async (c) => {
      const { principalId } = c.req.valid('param');
      const input = { principalId, address: null };
      return c.json(await setMemberAddress(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/members/{principalId}/webhook'),
      operationId: 'setMemberWebhook',
      description: `Sets the wake webhook of a member's fixed address, as PUT agents/{id}/webhook does for an agent's: One Brain calls it when a message needs the client that is signed in as them. Only the member themselves sets it. A workspace admin who is not that member only switches it off, with on false alone (403 for anything else). 409 for a member without a fixed address. ${OFF}.`,
      security,
      request: { params: MemberParams, body: body(WebhookBody, 'The webhook') },
      responses: { 200: json(WebhookSchema, 'The webhook, without its key'), ...errors },
    }),
    async (c) => {
      const input = { principalId: c.req.valid('param').principalId, ...c.req.valid('json') };
      return c.json(await setMemberWebhook(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/members/{principalId}/webhook'),
      operationId: 'getMemberWebhook',
      description: `A member's wake webhook with its last 20 calls. Never the key. The member themselves reads where it calls (url); a workspace admin who is not that member reads the rest, without url. 404 for a member that has none. ${OFF}.`,
      security,
      request: { params: MemberParams },
      responses: { 200: json(WebhookSchema, 'The webhook, without its key'), ...errors },
    }),
    async (c) => c.json(await getMemberWebhook(ctx, callerOf(c), c.req.valid('param')), 200),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/members/{principalId}/webhook'),
      operationId: 'removeMemberWebhook',
      description: `Takes a member's wake webhook away, with its key. The member themselves or a workspace admin. ${OFF}.`,
      security,
      request: { params: MemberParams },
      responses: { 204: { description: 'Removed' }, ...errors },
    }),
    async (c) => {
      await removeMemberWebhook(ctx, callerOf(c), c.req.valid('param'));
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/leave'),
      operationId: 'leaveWorkspace',
      security,
      request: { params: WorkspaceParams },
      responses: {
        204: { description: 'The caller is no longer a member' },
        ...errors,
        409: json(ErrorSchema, 'The last admin cannot leave (conflict)'),
      },
    }),
    async (c) => {
      await leaveWorkspace(ctx, callerOf(c));
      return c.body(null, 204);
    },
  );

  return router;
}
