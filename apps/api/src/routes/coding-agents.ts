import { createRoute, z } from '@hono/zod-openapi';
import {
  AGENT_CHAT_ID,
  AGENT_OPERATIONS,
  type AgentOperation,
  callAgents,
  requireAgentOperation,
  surfaceOf,
} from '@onebrain/domain';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import {
  type AppDeps,
  body,
  callerOf,
  errors,
  json,
  limited,
  newRouter,
  security,
  ws,
} from './shared.ts';

/** `skill_invoke` as `codingAgentsSkillInvoke`. */
const idOf = (op: string) =>
  `codingAgents${op.replace(/(?:^|_)([a-z])/g, (_, letter: string) => letter.toUpperCase())}`;

/** What an answer is known to have. What stands in it is the coding agents' own, and may grow. */
const answerOf = ({ answer }: AgentOperation) =>
  z.looseObject({
    v: z.literal(1).openapi({ description: 'The version of the form of this answer' }),
    ...Object.fromEntries(
      Object.entries(answer).map(([name, description]) => [
        name,
        z.unknown().optional().openapi({ description }),
      ]),
    ),
  });

/** The chat an agent calls from. The routes and `/mcp` take it (AMEM-161). */
export const AGENT_CHAT_HEADER = 'x-onebrain-agent-chat';
const Headers = z.object({
  [AGENT_CHAT_HEADER]: z.string().regex(AGENT_CHAT_ID).optional().openapi({
    description:
      'The chat this call comes from, by its id, when an agent in one makes it. A record: it gives no right',
    example: '261230-k3f9qa',
  }),
});

const responses = {
  ...errors,
  409: json(ErrorSchema, 'It is not possible now, and the message says why (conflict)'),
  410: json(
    ErrorSchema,
    'The cursor is ahead, of a chat that is gone or of another form (stale_cursor): read a snapshot with codingAgentsRead',
  ),
  429: {
    ...limited[429],
    description: `${limited[429].description}. Or a limit of this tree of agents, which the message names (limit_exceeded, without Retry-After)`,
  },
  503: {
    ...errors[503],
    description: `${errors[503].description}. Or the coding agents did not answer (unavailable, without Retry-After): a change may have been made, and the same idempotency_key gets its answer`,
  },
};

/**
 * One route for each operation of the coding agents (AMEM-161), made from their list. The domain
 * calls them, so a route is the entry's schema and nothing else. What a route waits for them it waits
 * outside of its slot (Away in gate.ts).
 */
export function codingAgentsRoutes({ ctx }: AppDeps) {
  const router = newRouter();
  for (const operation of AGENT_OPERATIONS) {
    const { op, scope, help, input } = operation;
    router.openapi(
      createRoute({
        method: 'post',
        path: ws(`/coding-agents/${op}`),
        operationId: idOf(op),
        description: `${help} Needs the ${scope} scope. 404 in a workspace without coding agents.`,
        security,
        // Before the body is read against its schema: where there are none, no body is wrong.
        middleware: async (c, next) => {
          requireAgentOperation(ctx, callerOf(c), op);
          await next();
        },
        request: {
          params: WorkspaceParams,
          headers: Headers,
          body: {
            ...body(input, 'What to do it with'),
            required: !input.safeParse({}).success,
          },
        },
        responses: { 200: json(answerOf(operation), 'The answer'), ...responses },
      }),
      async (c) => {
        const caller = callerOf(c);
        const access = {
          surface: surfaceOf(caller),
          away: c.get('away'),
          left: c.req.raw.signal,
          chat: c.req.header(AGENT_CHAT_HEADER) ?? null,
        };
        return c.json(await callAgents(ctx, caller, op, c.req.valid('json'), access), 200);
      },
    );
  }
  return router;
}
