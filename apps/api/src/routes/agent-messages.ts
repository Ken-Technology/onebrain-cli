import { createRoute, z } from '@hono/zod-openapi';
import {
  findSessions,
  listMessages,
  putSession,
  receivedMessages,
  sendMessage,
  takeMessages,
  touchFile,
  unansweredMessages,
} from '@onebrain/domain';
import { WorkspaceParams } from '../schemas/common.ts';
import {
  AgentLineSchema,
  AgentSessionCardSchema,
  FindAgentSessionsQuery,
  IncomingAgentMessageSchema,
  ListAgentMessagesQuery,
  LoggedAgentMessageSchema,
  PutAgentSessionBody,
  ReceivedAgentMessagesBody,
  SendAgentMessageBody,
  SentAgentMessageSchema,
  TakeAgentMessagesQuery,
  TouchAgentFileBody,
} from '../schemas/messages.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

/** Ends the description of every route of agent messages and of the message board. */
export const OFF = "404 while the workspace's agentMessages is off";

/**
 * Messages between AI agents while they work (DEV-33588). A session of an AI client has a short
 * address, and One Brain passes messages between those. Each route calls one function of
 * packages/domain/src/messages, which the task that builds it fills: this file stays as it is.
 */
export function agentMessagesRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/agent-sessions'),
      operationId: 'putAgentSession',
      description: `Registers a session of an AI client, or a sub-agent inside it, and answers its address. The same session again updates it. ${OFF}.`,
      security,
      request: {
        params: WorkspaceParams,
        body: body(PutAgentSessionBody, 'The session as the AI client knows it'),
      },
      responses: { 200: json(AgentSessionCardSchema, 'What the session is called'), ...errors },
    }),
    async (c) => c.json(await putSession(ctx, callerOf(c), c.req.valid('json')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-sessions'),
      operationId: 'findAgentSessions',
      description: `The agents the caller may message, at most 10: those that fit the words in find best. A private session shows only to its person's own agents: not to a team agent that an admin gave that person, which gets what anybody else's agent gets, and no message goes between the two. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: FindAgentSessionsQuery },
      responses: {
        200: json(z.object({ data: z.array(AgentLineSchema).max(10) }), 'The agents'),
        ...errors,
      },
    }),
    async (c) => c.json({ data: await findSessions(ctx, callerOf(c), c.req.valid('query')) }, 200),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agent-messages'),
      operationId: 'sendAgentMessage',
      description: `Sends a message to an agent, to the orchestrator or to all sub-agents of the sender, or answers a question. One to another person's agent, or to an agent of the workspace, waits for the workspace's access rules first. ${OFF}.`,
      security,
      request: {
        params: WorkspaceParams,
        body: body(SendAgentMessageBody, 'The text, and to or replyTo'),
      },
      responses: {
        201: json(
          z.object({ data: z.array(SentAgentMessageSchema) }),
          'One for each agent it went to',
        ),
        ...errors,
      },
    }),
    async (c) => {
      const input = { ...c.req.valid('json'), byTerminal: true };
      return c.json({ data: await sendMessage(ctx, callerOf(c), input) }, 201);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-messages'),
      operationId: 'listAgentMessages',
      description: `What the workspace's agents said to each other, as far as the caller may read it, newest first. Left out: what a session in a private folder or with a key for one folder sent or got (its own person reads that, and whoever was at the other end of a message keeps it), what an access rule hides from the caller, and what was not let through, or not yet (its sender's person reads that). A key for one folder reads only what its own sessions sent and got. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: ListAgentMessagesQuery },
      responses: {
        200: json(z.object({ data: z.array(LoggedAgentMessageSchema) }), 'The messages'),
        ...errors,
      },
    }),
    async (c) => c.json({ data: await listMessages(ctx, callerOf(c), c.req.valid('query')) }, 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-messages/waiting'),
      operationId: 'takeAgentMessages',
      description: `The messages that wait for a session of the caller and its sub-agents, oldest first, at most 100. They wait until POST agent-messages/received names them: the next read then has the ones after them. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: TakeAgentMessagesQuery },
      responses: {
        200: json(z.object({ data: z.array(IncomingAgentMessageSchema) }), 'The messages'),
        ...errors,
      },
    }),
    async (c) =>
      c.json({ data: await takeMessages(ctx, callerOf(c), c.req.valid('query').session) }, 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-messages/unanswered'),
      operationId: 'listUnansweredAgentMessages',
      description: `The questions a session of the caller got and has not answered, oldest first, at most 100, with those of its sub-agents that ended. For an agent that goes on after it was stopped: each is handed out once by agent-messages/waiting and never again. It changes nothing. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: TakeAgentMessagesQuery },
      responses: {
        200: json(z.object({ data: z.array(IncomingAgentMessageSchema) }), 'The questions'),
        ...errors,
      },
    }),
    async (c) =>
      c.json(
        { data: await unansweredMessages(ctx, callerOf(c), c.req.valid('query').session) },
        200,
      ),
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agent-messages/received'),
      operationId: 'receivedAgentMessages',
      description: `Marks messages as delivered, so they are not sent again. ${OFF}.`,
      security,
      request: {
        params: WorkspaceParams,
        body: body(ReceivedAgentMessagesBody, 'The session, and 1 to 100 ids'),
      },
      responses: { 204: { description: 'Noted' }, ...errors },
    }),
    async (c) => {
      await receivedMessages(ctx, callerOf(c), c.req.valid('json'));
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agent-files'),
      operationId: 'touchAgentFile',
      description: `Says that a session changed a file. When another session changed the same one, both get a notice, once: a second report says that it changed again. A file that more than 5 agents at work changed is noted, and nobody gets a notice about it. Only a keyed hash of the repository and the path is kept, and the branch. ${OFF}.`,
      security,
      request: {
        params: WorkspaceParams,
        body: body(TouchAgentFileBody, 'The session, the repository and the path inside it'),
      },
      responses: {
        204: {
          description: 'Noted',
          headers: {
            'Files-Noted': {
              description:
                'How many files it noted: `path` and all of `also`. A server from before `also` sends none, and noted `path` alone',
              schema: { type: 'integer' },
            },
          },
        },
        ...errors,
      },
    }),
    async (c) => {
      const noted = await touchFile(ctx, callerOf(c), c.req.valid('json'));
      c.header('Files-Noted', String(noted));
      return c.body(null, 204);
    },
  );

  return router;
}
