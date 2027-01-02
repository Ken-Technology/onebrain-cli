import { z } from '@hono/zod-openapi';
import { AGENT_HARNESSES, MESSAGE_KINDS } from '@onebrain/db';
import { orNull, WorkspaceParams } from './common.ts';

// The shapes of packages/domain/src/messages/board-types.ts, one name here for each type there.

const id = z.uuid();
const at = z.iso.datetime();
const count = z.number().int().min(0);
const query = (name: string) => ({ param: { name, in: 'query' as const } });
const path = (name: string) => ({ param: { name, in: 'path' as const } });

// Responses

export const AgentBoardPersonSchema = z
  .object({
    id,
    name: z.string(),
    me: z.boolean().openapi({ description: 'Whether it is the reader' }),
  })
  .openapi('AgentBoardPerson');

export const AgentBoardJobSchema = z
  .object({
    id,
    label: z.string().openapi({
      description:
        'Its short name on a line, one to three words. Never empty: without a summary the first words of its task, else its address. Somebody else\'s while an access rule is on: "A job of <person>"',
    }),
    title: z.string().nullable().openapi({
      description:
        'What it works on, one line. null when its task may not be shown and nothing was written yet',
    }),
    person: id.openapi({ description: 'Whose job it is' }),
    state: z.enum(['running', 'done']),
    startedAt: at,
    endedAt: at.nullable(),
    lastAt: at,
    now: z.string().nullable().openapi({
      description: 'How it stands, a few words. null before its first summary',
    }),
    helpers: count,
    needs: id.nullable().openapi({
      description: 'The newest talk of this job that needs the reader',
    }),
  })
  .openapi('AgentBoardJob', {
    description: 'A job: an AI session somebody started, with every session and sub-agent below it',
  });

export const AgentBoardAgentSchema = z
  .object({
    id,
    address: z.string(),
    name: z.string(),
    lead: z.boolean(),
    job: id,
    ended: z.literal(true).optional().openapi({
      description: 'It has ended: nothing gets to it any more. Left out while it runs',
    }),
  })
  .openapi('AgentBoardAgent', {
    description:
      'An agent named on the page. A lead is the top session of its job, any other is a helper',
  });

export const AgentBoardNamesSchema = z
  .object({ people: z.array(AgentBoardPersonSchema), jobs: z.array(AgentBoardJobSchema) })
  .openapi('AgentBoardNames', {
    description:
      'Who and what an answer names. Every id in an answer that is a person\'s or a job\'s is in here once: somebody who left as "Someone who left", and a job the reader may not read, but whose agent is in a talk they may, by its person alone',
  });

export const AgentBoardAskSchema = z
  .object({
    person: id.openapi({ description: 'The person it needs. Not always the reader' }),
    why: z.enum(['unanswered', 'disagreement', 'approval']),
    question: z.string().nullable(),
    options: z.array(z.string()).openapi({
      description: 'Two or three answers to pick from, or none',
    }),
  })
  .openapi('AgentBoardAsk', { description: 'What a talk needs a person for' });

export const AgentBoardTalkSchema = z
  .object({
    id,
    state: z.enum(['open', 'needs', 'waiting', 'settled']),
    stateAt: at.openapi({ description: 'Since when it is in that state' }),
    title: z.string().nullable().openapi({
      description:
        'The outcome in one sentence. Without one the reader may see, the first line of its first message. null when that was deleted',
    }),
    detail: z.string().nullable().openapi({ description: 'One or two sentences more' }),
    jobs: z.array(id).openapi({
      description: 'The jobs in it, the one that started it first',
    }),
    messages: count,
    firstAt: at,
    lastAt: at,
    ask: orNull(AgentBoardAskSchema).openapi({ description: 'Only while state is needs' }),
    starred: z.boolean(),
    unread: z.boolean().openapi({
      description: 'Something in it is newer than what the reader opened',
    }),
    done: z.boolean().openapi({
      description: 'The reader took it off the list. A newer message brings it back',
    }),
  })
  .openapi('AgentBoardTalk', { description: 'What agents wrote to each other about one thing' });

export const AgentBoardNotesLineSchema = z
  .object({
    job: id,
    notes: count,
    lastAt: at,
    text: z.string().nullable().openapi({
      description: "The job's summary as plain text, null before its first",
    }),
  })
  .openapi('AgentBoardNotesLine', { description: 'The routine notes of one job, as one line' });

const counted = {
  count: count.max(99).openapi({
    description: 'How many the reader may read, counted up to 99',
  }),
  more: z.boolean().openapi({ description: 'There are more than count says ("99+")' }),
};
const nextCursor = z.string().nullable().openapi({ description: 'null on the last page' });
const list = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), ...counted, nextCursor });
export const AgentBoardTalkListSchema = list(AgentBoardTalkSchema).openapi('AgentBoardTalkList', {
  description: 'One page of a list of talks, newest first',
});
export const AgentBoardNotesListSchema = list(AgentBoardNotesLineSchema).openapi(
  'AgentBoardNotesList',
  { description: 'One page of the jobs with routine notes, newest first' },
);

export const AgentBoardSchema = AgentBoardNamesSchema.extend({
  since: at.openapi({
    description:
      'The time the paragraph on top starts at: when the reader last looked, or a day ago when `looked` is false',
  }),
  looked: z.boolean().openapi({
    description:
      'Whether the reader looked at the board before this visit. When false, nothing on the page may say that they did',
  }),
  olderMessages: z.string().nullable().openapi({
    description:
      'One sentence, in English, while messages from before an access rule are still looked at: until then those between other people are missing here. null when none is, and always for an agent. The same for every person',
  }),
  needs: AgentBoardTalkListSchema,
  waiting: AgentBoardTalkListSchema,
  between: AgentBoardTalkListSchema,
  inside: AgentBoardTalkListSchema,
  notes: AgentBoardNotesListSchema,
  starred: z.object(counted),
}).openapi('AgentBoard', {
  description:
    'The first screen of the message board. people also names everyone who has a job on the board, so the page can offer them as a filter',
});

export const AgentBoardPartSchema = z
  .object({ text: z.string(), talk: id.optional(), job: id.optional() })
  .openapi('AgentBoardPart', {
    description:
      'Text with links in it comes as one part after the other. A part links to a talk, to a job, or to nothing',
  });

export const AgentBoardMessageSchema = z
  .object({
    id,
    kind: z.enum(MESSAGE_KINDS),
    from: id.nullable().openapi({
      description:
        "The agent that wrote it. null for a notice from One Brain and for a person's own words",
    }),
    person: id.nullable().openapi({ description: 'The person who wrote it on the board' }),
    to: z.array(id).openapi({
      description: 'The agents it went to: more than one when the same words went to several',
    }),
    at: at.openapi({
      description: 'Of the same words to several agents, when the last of them went out',
    }),
    text: z.string().nullable().openapi({ description: 'null once the text was deleted' }),
  })
  .openapi('AgentBoardMessage');

export const AgentBoardMissingSchema = z
  .object({
    agent: id.openapi({ description: 'In agents, unless the reader may not see it any more' }),
    state: z.enum(['checking', 'kept', 'unchecked', 'ended']).openapi({
      description:
        'checking: it gets the words within seconds or not at all. kept: an access rule keeps them from it. unchecked: the access rules could not be checked, so they were not sent. ended: the agent has ended, or cannot be reached any more. Which rule it was is never told',
    }),
  })
  .openapi('AgentBoardMissing', { description: "An agent that does not have a person's words" });

const sentCounts = {
  sent: count.openapi({ description: 'How many agents it went to' }),
  checking: count.openapi({
    description:
      'How many agents get it only once it was checked against the access rules, which takes a few seconds. Send the same request again to hear how it came out. 0 while no rule is on',
  }),
  refused: count.openapi({
    description:
      'How many agents did not get it: missing says which and why. They are told nothing',
  }),
};
const missing = z.array(AgentBoardMissingSchema).openapi({
  description: 'Each agent of checking and refused, oldest first',
});

export const AgentBoardAnswerSchema = z
  .object({
    id: id.nullable().openapi({
      description:
        "The answer's own id: the same request with it says what became of the words, from any browser, and sends nothing. null for one from before the ids were kept",
    }),
    message: id.nullable().openapi({
      description:
        'The message in messages that holds the words for the agents that have them. null when none has them yet, or that message is on another page',
    }),
    text: z.string().nullable().optional().openapi({
      description:
        'The words, only while no agent has them (sent is 0): no message holds them then. null once they were deleted',
    }),
    at: at.openapi({ description: 'When the person sent them' }),
    ...sentCounts,
    missing: z
      .array(
        AgentBoardMissingSchema.extend({
          again: z.literal(true).optional().openapi({
            description:
              'The same words went to it once more since: a later answer or message says what became of them. Left out when they did not',
          }),
        }).openapi('AgentBoardAnswerMissing'),
      )
      .openapi({ description: 'Each agent of checking and refused, oldest first' }),
  })
  .openapi('AgentBoardAnswer', {
    description: "One of the reader's own answers in a talk that not every agent has",
  });

export const AgentBoardTalkPageSchema = AgentBoardNamesSchema.extend({
  talk: AgentBoardTalkSchema,
  messages: z.array(AgentBoardMessageSchema).openapi({
    description: 'The newest 200, oldest first',
  }),
  olderCursor: z.string().nullable().openapi({
    description: 'Give it as cursor for the 200 before',
  }),
  agents: z.array(AgentBoardAgentSchema),
  answers: z.array(AgentBoardAnswerSchema).optional().openapi({
    description:
      'Only for the person who wrote them, and only while an access rule is on or one that was on has been removed: their answers among these messages that not every agent has, oldest first. Left out when there are none',
  }),
}).openapi('AgentBoardTalkPage', { description: 'A talk opened' });

export const AgentBoardHelperSchema = z
  .object({
    agent: id,
    state: z.enum(['running', 'done']),
    last: z.object({ text: z.string().nullable(), at }).nullable().openapi({
      description: 'The last thing it wrote that the reader may read',
    }),
  })
  .openapi('AgentBoardHelper');

export const AgentBoardJobPageSchema = AgentBoardNamesSchema.extend({
  job: AgentBoardJobSchema,
  needs: orNull(AgentBoardTalkSchema).openapi({ description: 'The talk job.needs names, whole' }),
  summary: z.array(AgentBoardPartSchema),
  summaryMessages: count.nullable().openapi({
    description:
      'How many messages the summary rests on. null without one, and for an agent of the workspace unless the summary is for everybody',
  }),
  messages: count,
  notes: count,
  lastNoteAt: at.nullable(),
  open: z
    .object({ harness: z.enum(AGENT_HARNESSES), session: z.string() })
    .nullable()
    .openapi({
      description: "How to open the session. Only for the reader's own job",
    }),
  helpers: z.array(AgentBoardHelperSchema),
  talks: AgentBoardTalkListSchema,
  agents: z.array(AgentBoardAgentSchema),
}).openapi('AgentBoardJobPage', { description: 'A job opened' });

export const AgentBoardNotesPageSchema = AgentBoardNamesSchema.extend({
  data: z.array(AgentBoardMessageSchema).openapi({ description: 'Newest first' }),
  ...counted,
  nextCursor,
  agents: z.array(AgentBoardAgentSchema),
}).openapi('AgentBoardNotesPage', {
  description:
    "One page of the routine notes of a job. count and more are of the notes this request asks for: one helper's when agent is given",
});

export const AgentBoardBriefSchema = z
  .object({
    state: z.enum(['ready', 'writing', 'none']).openapi({
      description: 'writing: ask again in 2 seconds. none: nothing to say, or no model to say it',
    }),
    since: at,
    text: z.array(AgentBoardPartSchema),
    messages: count.openapi({ description: 'How many messages it rests on' }),
  })
  .openapi('AgentBoardBrief', { description: 'The paragraph on top' });

export const AgentBoardPieceSchema = z
  .object({
    text: z.string(),
    marks: z.array(z.tuple([count, count])).openapi({
      description: '[start, end) in text, in UTF-16 units, in order',
    }),
  })
  .openapi('AgentBoardPiece', { description: 'A piece of a text around what matched' });

const found = <T extends z.ZodRawShape>(item: T) =>
  z.object({ data: z.array(z.object(item)), more: z.boolean() });
const matchedAt = at.openapi({
  description:
    'When the message that matched was written. For what a talk or a job is called: its last message then',
});
export const AgentBoardSearchSchema = AgentBoardNamesSchema.extend({
  found: z.object({
    talks: found({
      talk: AgentBoardTalkSchema,
      at: matchedAt,
      piece: AgentBoardPieceSchema,
      notice: z.literal(true).optional().openapi({
        description: "The piece is from a notice: One Brain's own words, and no agent's",
      }),
    }),
    jobs: found({
      job: id,
      notes: count.openapi({ description: 'How many routine notes the job has' }),
      at: matchedAt,
      piece: AgentBoardPieceSchema,
    }),
    notes: found({ note: AgentBoardMessageSchema, job: id, piece: AgentBoardPieceSchema }),
  }),
  agents: z.array(AgentBoardAgentSchema),
}).openapi('AgentBoardSearch', { description: 'What a search found, in three groups' });

export const AgentTalkMarksSchema = AgentBoardTalkSchema.pick({
  done: true,
  starred: true,
  unread: true,
}).openapi('AgentTalkMarks', { description: "The reader's own marks on a talk" });

export const SentAgentAnswerSchema = z
  .object({
    ...sentCounts,
    missing: missing.optional().openapi({
      description:
        'Each agent of checking and refused, oldest first. Only while checking or refused is not 0, as agents, people and jobs',
    }),
    agents: z.array(AgentBoardAgentSchema).optional().openapi({
      description: 'The agents in missing, as the talk names them',
    }),
    people: z.array(AgentBoardPersonSchema).optional(),
    jobs: z.array(AgentBoardJobSchema).optional(),
  })
  .openapi('SentAgentAnswer');

// Requests

export const TalkParams = WorkspaceParams.extend({ talk: id.openapi(path('talk')) });
export const JobParams = WorkspaceParams.extend({ job: id.openapi(path('job')) });

const cursor = z.string().max(200).optional().openapi(query('cursor'));
const person = id.optional().openapi({
  ...query('person'),
  description: "Only this person's agents",
});
const limit = (max: number, usual: number) =>
  z.coerce.number().int().min(1).max(max).default(usual).openapi(query('limit'));

export const AgentBoardQuery = z.object({ person });

export const ListAgentTalksQuery = z.object({
  list: z
    .enum(['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'])
    .default('all')
    .openapi(query('list')),
  person,
  job: id.optional().openapi({ ...query('job'), description: 'Only the talks of this job' }),
  cursor,
  limit: limit(100, 50),
});

export const AgentTalkQuery = z.object({ cursor });

export const MarkAgentTalkBody = z
  .strictObject({
    done: z.boolean().optional(),
    starred: z.boolean().optional(),
    read: z.boolean().optional(),
    seen: at.optional().openapi({
      description:
        'The newest time the page showed, exactly as this API gave it: `at` of a message or `lastAt` of the talk. Done and read go up to it and no further, so a message that came in since stays unread and brings the talk back. Left out, they cover the whole talk',
    }),
  })
  .refine(
    (value) => value.done !== undefined || value.starred !== undefined || value.read !== undefined,
    'Give at least one of done, starred and read',
  )
  .openapi('MarkAgentTalkBody');

export const ListAgentJobsQuery = z.object({ person, cursor, limit: limit(100, 40) });

export const ListAgentJobNotesQuery = z.object({
  agent: id.optional().openapi({
    ...query('agent'),
    description: 'Only what this agent of the job wrote',
  }),
  cursor,
  limit: limit(100, 20),
});

export const SearchAgentMessagesBody = z
  .object({
    q: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(50).optional().openapi({
      description: 'The most hits in each group. 10 when left out',
    }),
  })
  .openapi('SearchAgentMessagesBody');

export const AnswerAgentTalkBody = z
  .strictObject({
    text: z.string().min(1).max(8000).openapi({
      description: 'The words. Spaces and characters nobody sees alone are refused',
    }),
    question: z.string().min(1).max(16_000).optional().openapi({
      description:
        "The question the person had before them, as One Brain gave it: ask.question of the talk, or the text of a question in it. The words then answer that one alone. Left out, they answer every open question up to the reader's mark in the talk",
    }),
    id: z.uuid().optional().openapi({
      description:
        'Made by the page, a new one for each answer. The same id again sends nothing and says what became of the first, so an answer whose reply was lost can be sent again',
    }),
    agents: z.array(id).min(1).optional().openapi({
      description:
        'Send the same words again, with a new id, to these agents of the talk alone. Each must have missed them: the last time this person sent it these words they were refused. They answer what they answered then, and question is not looked at. Left out, the words go to every agent',
    }),
  })
  .openapi('AnswerAgentTalkBody');
