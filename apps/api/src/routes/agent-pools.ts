import { createRoute, z } from '@hono/zod-openapi';
import { getPool, listPools, removePoolMember, setPoolMember } from '@onebrain/domain';
import { PoolMemberBody, PoolMemberParams, PoolParams, PoolSchema } from '../schemas/admin.ts';
import { WorkspaceParams } from '../schemas/common.ts';
import { OFF } from './agent-messages.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

const WHO = "The person whose agents the pool's members are, or a workspace admin, and never a key";

/**
 * Pools of agents (DEV-34831): one fixed address, such as help-bot, that several others stand
 * behind. A question to it goes to one member, by load. What a pool is and who is handed a message:
 * packages/db/sql/438-agent-pools.sql.
 */
export function agentPoolsRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-pools'),
      operationId: 'listAgentPools',
      description: `The pools of the workspace that the caller may change, each with its members: whether the pool gives a member a task now and why not, its open and waiting questions, and its use over the last 24 hours. ${WHO}. ${OFF}.`,
      security,
      request: { params: WorkspaceParams },
      responses: { 200: json(z.object({ data: z.array(PoolSchema) }), 'The pools'), ...errors },
    }),
    async (c) => c.json(await listPools(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-pools/{pool}'),
      operationId: 'getAgentPool',
      description: `One pool with its members. ${WHO}: 404 for anybody else, as for a name that is no pool. ${OFF}.`,
      security,
      request: { params: PoolParams },
      responses: { 200: json(PoolSchema, 'The pool'), ...errors },
    }),
    async (c) => c.json(await getPool(ctx, callerOf(c), { pool: c.req.valid('param').pool }), 200),
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/agent-pools/{pool}/members/{principal}'),
      operationId: 'setAgentPoolMember',
      description: `Puts the fixed address of an agent, or of a person, into a pool, and makes the pool with its first member. A question to the pool's address then goes to one member: one that can take a task before one that cannot, then the shortest line of open and waiting questions, then the least use in the last 24 hours. Each member keeps its own address, key and wake webhook, and a message to its own address goes to it alone. A sender reaches only the members it could message directly. All members are one person's own agents, or all are agents of the workspace: 409 for any other mix, and for one without a fixed address. With paused, pauses or resumes a member. Whoever may give the member its address (its owner or a workspace admin), and for a pool that is there, who may change it: the person whose agents its members are, or a workspace admin. Never a key. 409 for a name that an agent or a person has. ${OFF}.`,
      security,
      request: { params: PoolMemberParams, body: body(PoolMemberBody, 'Whether it is paused') },
      responses: { 200: json(PoolSchema, 'The pool as it is now'), ...errors },
    }),
    async (c) => {
      const { pool, principal } = c.req.valid('param');
      const { paused } = c.req.valid('json');
      return c.json(
        await setPoolMember(ctx, callerOf(c), { pool, principalId: principal, paused }),
        200,
      );
    },
  );

  router.openapi(
    createRoute({
      method: 'delete',
      path: ws('/agent-pools/{pool}/members/{principal}'),
      operationId: 'removeAgentPoolMember',
      description: `Takes a member out of a pool. What the pool gave it and it did not take yet goes to the other members. With its last member the pool goes, and its name is free for the same owner or an admin. ${WHO}. 404 for one that is no member. ${OFF}.`,
      security,
      request: { params: PoolMemberParams },
      responses: {
        200: json(
          z.object({ removed: z.enum(['member', 'pool']) }),
          'member, or pool when the pool went with its last member',
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { pool, principal } = c.req.valid('param');
      return c.json(
        await removePoolMember(ctx, callerOf(c), { pool, principalId: principal }),
        200,
      );
    },
  );

  return router;
}
