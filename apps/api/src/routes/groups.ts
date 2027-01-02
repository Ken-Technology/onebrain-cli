import { createRoute, z } from '@hono/zod-openapi';
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  listGroupMembers,
  listGroups,
  removeGroupMember,
  updateGroup,
} from '@onebrain/domain';
import {
  AddGroupMemberBody,
  CreateGroupBody,
  GroupMemberParams,
  GroupSchema,
  MemberSchema,
  UpdateGroupBody,
} from '../schemas/admin.ts';
import { ErrorSchema, IdParams, WorkspaceParams } from '../schemas/common.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Groups of members, and who is in them. */
export function groupsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/groups'),
      operationId: 'listGroups',
      security,
      request: { params: WorkspaceParams },
      responses: { 200: json(z.object({ data: z.array(GroupSchema) }), 'The groups'), ...errors },
    }),
    async (c) => c.json(await listGroups(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/groups'),
      operationId: 'createGroup',
      security,
      request: { params: WorkspaceParams, body: body(CreateGroupBody, 'The group name') },
      responses: { 201: json(GroupSchema, 'The new group'), ...errors },
    }),
    async (c) => c.json(await createGroup(ctx, callerOf(c), c.req.valid('json')), 201),
  );

  router.openapi(
    createRoute({
      method: 'patch',
      path: ws('/groups/{id}'),
      operationId: 'updateGroup',
      security,
      request: { params: IdParams, body: body(UpdateGroupBody, 'The new name') },
      responses: {
        200: json(GroupSchema, 'The group with the new name'),
        ...errors,
        409: json(ErrorSchema, 'Another group of the workspace has that name (conflict)'),
      },
    }),
    async (c) =>
      c.json(
        await updateGroup(ctx, callerOf(c), {
          id: c.req.valid('param').id,
          ...c.req.valid('json'),
        }),
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/groups/{id}'),
      operationId: 'deleteGroup',
      security,
      request: { params: IdParams },
      responses: { 204: { description: 'Deleted' }, ...errors },
    }),
    async (c) => {
      await deleteGroup(ctx, callerOf(c), { id: c.req.valid('param').id });
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/groups/{id}/members'),
      operationId: 'listGroupMembers',
      security,
      request: { params: IdParams },
      responses: {
        200: json(z.object({ data: z.array(MemberSchema) }), 'The members of the group'),
        ...errors,
      },
    }),
    async (c) =>
      c.json(await listGroupMembers(ctx, callerOf(c), { id: c.req.valid('param').id }), 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/groups/{id}/members'),
      operationId: 'addGroupMember',
      security,
      request: { params: IdParams, body: body(AddGroupMemberBody, 'The member to add, by email') },
      responses: { 201: json(MemberSchema, 'The member, now in the group'), ...errors },
    }),
    async (c) =>
      c.json(
        await addGroupMember(ctx, callerOf(c), {
          id: c.req.valid('param').id,
          ...c.req.valid('json'),
        }),
        201,
      ),
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/groups/{id}/members/{principalId}'),
      operationId: 'removeGroupMember',
      security,
      request: { params: GroupMemberParams },
      responses: { 204: { description: 'Removed from the group' }, ...errors },
    }),
    async (c) => {
      const { id, principalId } = c.req.valid('param');
      await removeGroupMember(ctx, callerOf(c), { id, principalId });
      return c.body(null, 204);
    },
  );

  return router;
}
