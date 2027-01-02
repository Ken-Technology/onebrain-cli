import { createRoute } from '@hono/zod-openapi';
import {
  answerTalk,
  getBoard,
  getBoardBrief,
  getJob,
  getTalk,
  listJobs,
  listNotes,
  listTalks,
  markTalk,
  searchMessages,
} from '@onebrain/domain';
import { ErrorSchema, WorkspaceParams } from '../schemas/common.ts';
import {
  AgentBoardBriefSchema,
  AgentBoardJobPageSchema,
  AgentBoardNamesSchema,
  AgentBoardNotesListSchema,
  AgentBoardNotesPageSchema,
  AgentBoardQuery,
  AgentBoardSchema,
  AgentBoardSearchSchema,
  AgentBoardTalkListSchema,
  AgentBoardTalkPageSchema,
  AgentTalkMarksSchema,
  AgentTalkQuery,
  AnswerAgentTalkBody,
  JobParams,
  ListAgentJobNotesQuery,
  ListAgentJobsQuery,
  ListAgentTalksQuery,
  MarkAgentTalkBody,
  SearchAgentMessagesBody,
  SentAgentAnswerSchema,
  TalkParams,
} from '../schemas/message-board.ts';
import { OFF } from './agent-messages.ts';
import { type AppDeps, body, callerOf, errors, json, newRouter, security, ws } from './shared.ts';

const FOLDER = '403 to a key limited to one folder';
const PERSON = "403 to an agent's key and to a key limited to one folder";

/**
 * The message board: where people read what their agents wrote to each other (DEV-33712), and where
 * each value on its screens comes from is in docs/agent-board.md. Each route calls one function of
 * packages/domain/src/messages, which the task that builds it fills: this file stays as it is.
 */
export function agentBoardRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board'),
      operationId: 'getAgentBoard',
      description: `The first lines of every list on the message board: talks that need the reader, that wait for something else, between jobs and inside one job, and the routine notes. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: AgentBoardQuery },
      responses: { 200: json(AgentBoardSchema, 'The board'), ...errors },
    }),
    async (c) => c.json(await getBoard(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board/talks'),
      operationId: 'listAgentTalks',
      description: `One list of talks, newest first. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: ListAgentTalksQuery },
      responses: {
        200: json(AgentBoardTalkListSchema.and(AgentBoardNamesSchema), 'One page of the list'),
        ...errors,
      },
    }),
    async (c) => c.json(await listTalks(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board/talks/{talk}'),
      operationId: 'getAgentTalk',
      description: `A talk with its newest 200 messages, or the 200 before a cursor. One the reader may not read answers 404 as one that is not there. While an access rule is on, and once one that was on has been removed, the person who wrote an answer among them that not every agent has also gets it in answers, and nobody else does. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: TalkParams, query: AgentTalkQuery },
      responses: { 200: json(AgentBoardTalkPageSchema, 'The talk'), ...errors },
    }),
    async (c) => {
      const input = { ...c.req.valid('query'), talk: c.req.valid('param').talk };
      return c.json(await getTalk(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'put',
      path: ws('/agent-board/talks/{talk}/mark'),
      operationId: 'markAgentTalk',
      description: `Sets the reader's own marks on a talk: done, starred, read. Nobody else sees them. ${PERSON}. ${OFF}.`,
      security,
      request: {
        params: TalkParams,
        body: body(MarkAgentTalkBody, 'At least one of done, starred and read'),
      },
      responses: { 200: json(AgentTalkMarksSchema, 'The marks as they are now'), ...errors },
    }),
    async (c) => {
      const input = { ...c.req.valid('json'), talk: c.req.valid('param').talk };
      return c.json(await markTalk(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board/jobs'),
      operationId: 'listAgentJobs',
      description: `The routine notes, one line for each job, newest first. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, query: ListAgentJobsQuery },
      responses: {
        200: json(AgentBoardNotesListSchema.and(AgentBoardNamesSchema), 'One page of the list'),
        ...errors,
      },
    }),
    async (c) => c.json(await listJobs(ctx, callerOf(c), c.req.valid('query')), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board/jobs/{job}'),
      operationId: 'getAgentJob',
      description: `A job: how it stands, its summary, its helpers and its talks. One the reader may not read answers 404 as one that is not there. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: JobParams },
      responses: { 200: json(AgentBoardJobPageSchema, 'The job'), ...errors },
    }),
    async (c) => c.json(await getJob(ctx, callerOf(c), c.req.valid('param').job), 200),
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board/jobs/{job}/notes'),
      operationId: 'listAgentJobNotes',
      description: `The routine notes of a job, or of one agent in it, newest first. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: JobParams, query: ListAgentJobNotesQuery },
      responses: { 200: json(AgentBoardNotesPageSchema, 'One page of the notes'), ...errors },
    }),
    async (c) => {
      const input = { ...c.req.valid('query'), job: c.req.valid('param').job };
      return c.json(await listNotes(ctx, callerOf(c), input), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'get',
      path: ws('/agent-board/brief'),
      operationId: 'getAgentBrief',
      description: `The paragraph on top: what the agents agreed since the reader last looked. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: WorkspaceParams },
      responses: { 200: json(AgentBoardBriefSchema, 'The paragraph, or how far it is'), ...errors },
    }),
    async (c) => c.json(await getBoardBrief(ctx, callerOf(c)), 200),
  );

  router.openapi(
    createRoute({
      method: 'post', // as POST search: an address is logged on its way, and these are somebody's words
      path: ws('/agent-board/search'),
      operationId: 'searchAgentMessages',
      description: `Finds talks, jobs and routine notes by their words, at most limit of each. ${FOLDER}. ${OFF}.`,
      security,
      request: { params: WorkspaceParams, body: body(SearchAgentMessagesBody, 'The words') },
      responses: { 200: json(AgentBoardSearchSchema, 'What it found'), ...errors },
    }),
    async (c) => {
      const { q, limit = 10 } = c.req.valid('json');
      return c.json(await searchMessages(ctx, callerOf(c), { q, limit }), 200);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: ws('/agent-board/talks/{talk}/answer'),
      operationId: 'answerAgentTalk',
      description: `Sends the reader's own words to the agents in a talk, as the answer to the question they had before them. While an access rule is on, words to another person's agent or to a team agent are checked first: the answer says how many wait (checking), and the same request with the same \`id\` says how many of them were held back (refused), and missing which agents and why. That request is answered by its \`id\` before anything else is asked of the talk, so it sends nothing again. With \`agents\` the same words go once more, to those that missed them alone. All three numbers are 0 when no agent is left that may read them, in a talk somebody keeps to their own agents, and the agent that asked said that it ended: then the words settled the reader's own questions and went to nobody, and the same \`id\` answers so again. ${PERSON}. ${OFF}.`,
      security,
      request: { params: TalkParams, body: body(AnswerAgentTalkBody, 'The words') },
      responses: {
        201: json(SentAgentAnswerSchema, 'How many agents it went to'),
        ...errors,
        409: json(
          ErrorSchema,
          'Nothing was sent (conflict): somebody else answered since the caller opened the talk, or it does not ask `question` any more (both error.reason answered), or every agent in it has ended (error.reason ended). With `agents`: one of them did not miss these words, or may still get them (error.reason not_missed), or has ended (error.reason ended)',
        ),
      },
    }),
    async (c) => {
      const input = { ...c.req.valid('json'), talk: c.req.valid('param').talk };
      return c.json(await answerTalk(ctx, callerOf(c), input), 201);
    },
  );

  return router;
}
