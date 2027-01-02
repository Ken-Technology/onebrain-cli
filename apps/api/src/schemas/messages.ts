import { z } from '@hono/zod-openapi';
import { AGENT_HARNESSES, AGENT_SESSION_STATES, MESSAGE_KINDS, MESSAGE_STATES } from '@onebrain/db';
import { ADDRESS, ANY_ADDRESS } from '@onebrain/domain';

const id = z.uuid();
const at = z.iso.datetime();
const query = (name: string) => ({ param: { name, in: 'query' as const } });
const clientId = z.string().min(1).max(200);
const HarnessSchema = z.enum(AGENT_HARNESSES);
const SessionStateSchema = z.enum(AGENT_SESSION_STATES);
const MessageKindSchema = z.enum(MESSAGE_KINDS);
/** One kind or several of them, as a query names them: note,question. */
const KINDS = new RegExp(`^(${MESSAGE_KINDS.join('|')})(,(${MESSAGE_KINDS.join('|')}))*$`);
/** The address of a session, k7f2, or of a sub-agent inside it, k7f2.1. */
const SessionAddressSchema = z.string().regex(ADDRESS, 'An agent address, such as k7f2 or k7f2.1');
/** That, or the fixed address of an agent, such as help-bot (DEV-34828). */
const AddressSchema = z
  .string()
  .regex(ANY_ADDRESS, 'An agent address, such as k7f2, k7f2.1 or help-bot');

// Responses

export const AgentSessionCardSchema = z
  .object({
    address: z.string(),
    orchestrator: z.string().nullable().openapi({
      description: 'The address of the session that started this one',
    }),
    intro: z.string().openapi({
      description: 'What to tell the agent once, at its start. Every answer has it',
    }),
  })
  .openapi('AgentSessionCard');

export const AgentLineSchema = z
  .object({
    address: z.string(),
    relation: z
      .enum(['self', 'orchestrator', 'sub_agent', 'sibling', 'yours', 'teammate'])
      .openapi({
        description:
          'Who it is to the agent that asks. yours: another agent of the same person. teammate: an agent of someone else',
      }),
    who: z.string().nullable().openapi({
      description: "The name of its person; null for the caller's own person",
    }),
    harness: HarnessSchema,
    repo: z.string().nullable(),
    branch: z.string().nullable(),
    task: z.string().nullable().openapi({ description: 'One line on what it does' }),
    files: z.array(z.string()).optional().openapi({
      description:
        'The files among the words of find that it changed: why it was found. Left out for an agent that fits by its other fields alone',
    }),
    state: SessionStateSchema,
    orchestrator: z.string().nullable(),
    seenAt: at.openapi({
      description:
        'When it was last seen. For a fixed address that never called: when it got the address',
    }),
    fixed: z.boolean().optional().openapi({
      description:
        'It has a fixed address: it is there between its calls and before the first, with state idle unless it called in the last 11 minutes. A message to it waits until it takes it, and nothing wakes it. Left out for any other agent',
    }),
    calledAt: at.nullable().optional().openapi({
      description: 'Only with fixed: its last call, null while it never called',
    }),
    pool: z
      .array(
        z.object({
          address: z.string().openapi({ description: "The member's own fixed address" }),
          takes: z.boolean().openapi({ description: 'Whether the pool gives it a task now' }),
          open: z.number().int().openapi({ description: 'Questions that have their turn' }),
          waiting: z.number().int().openapi({ description: 'Questions in line behind them' }),
        }),
      )
      .optional()
      .openapi({
        description:
          'It is a pool: an address that these agents stand behind, those of them the caller may write to. A question to it goes to one of them, by load. Left out for any other line',
      }),
  })
  .openapi('AgentLine');

export const SentAgentMessageSchema = z
  .object({
    id,
    to: z.string().openapi({ description: "The address it was written to: a pool's, with member" }),
    member: z.string().optional().openapi({
      description: 'Only for a message to a pool: the address of the member that got it',
    }),
    state: z.enum(['sent', 'checking']).openapi({
      description:
        "checking: to another person's agent or to an agent of the workspace, and not there until the workspace's access rules were asked",
    }),
    ref: z.string().nullable().openapi({
      description: "A question's short name, which its answer gives in replyTo",
    }),
    note: z.string().optional().openapi({
      description:
        'Only for an answer to an agent that has ended: it settled the question, and who can still be told',
    }),
  })
  .openapi('SentAgentMessage');

export const IncomingAgentMessageSchema = z
  .object({
    id,
    to: z.string().openapi({ description: 'The address it is for' }),
    agent: z.string().openapi({
      description: "The AI client's id of the sub-agent it is for; empty for the session itself",
    }),
    kind: MessageKindSchema,
    wake: z.boolean().openapi({ description: 'Whether it starts an agent that is idle' }),
    show: z.string().openapi({ description: 'The words to put in front of the agent, complete' }),
    sentAt: at,
  })
  .openapi('IncomingAgentMessage');

export const LoggedAgentMessageSchema = z
  .object({
    id,
    kind: MessageKindSchema,
    from: z.string().nullable().openapi({
      description:
        "null for a notice from One Brain itself, for a person's own words, and for a session that turned private since: whoever was given its message keeps it, without its address",
    }),
    fromWho: z.string().nullable(),
    to: z.string().nullable().openapi({
      description:
        'null for a session that turned private since: whoever sent it the message keeps it, without its address',
    }),
    toWho: z.string(),
    text: z.string().nullable().openapi({ description: 'null once the text was deleted' }),
    state: z.enum(MESSAGE_STATES),
    replyTo: z.string().nullable(),
    sentAt: at,
  })
  .openapi('LoggedAgentMessage');

// Requests

export const PutAgentSessionBody = z
  .object({
    harness: HarnessSchema,
    session: clientId.openapi({ description: "The AI client's own id of the session" }),
    agent: clientId.optional().openapi({
      description: "The AI client's id of a sub-agent inside the session",
    }),
    parent: SessionAddressSchema.optional().openapi({
      description:
        "The address of the session that started this one. A private session, or one of a key for one folder, takes it among its person's own agents only",
    }),
    repo: z.string().max(200).optional(),
    branch: z.string().max(300).optional(),
    task: z.string().max(200).optional().openapi({ description: 'One line on what it does' }),
    private: z.boolean().optional().openapi({
      description: "Its folder is marked private: only its person's own agents find it",
    }),
    state: SessionStateSchema,
  })
  .openapi('PutAgentSessionBody');

export const FindAgentSessionsQuery = z.object({
  find: z
    .string()
    .max(200)
    .default('')
    .openapi({
      ...query('find'),
      description:
        'Words, each a part of the address, repository, branch, task, person or client of an agent, in upper or lower case: so an issue key such as ABC-123 finds who has it in its branch or task. A word `owner/repo:path`, such as `acme/acme-app:src/billing.ts`, also fits an agent that changed that file: the whole path from the root of the repository, as the file is called, and `repo:path` where the remote of the repository names no owner. No part of a path is found: only a keyed hash of it is kept',
    }),
  from: AddressSchema.optional().openapi({
    ...query('from'),
    description: 'The address of the agent that asks',
  }),
});

const message = {
  from: AddressSchema.openapi({ description: "The sender's own address" }),
  // Claude Code cuts what a hook gives at 10,000 characters, and the introduction goes in front.
  text: z.string().min(1).max(8000),
  private: z.boolean().optional().openapi({
    description:
      "The command that sends it runs in a folder marked private: it goes out only as a session of that folder, which only its person's own agents read",
  }),
};
const receiver = z.union([AddressSchema, z.enum(['orchestrator', 'sub-agents'])]);
// Strict: a message either goes to somebody or answers a question. An answer may name who asked in
// `to` as well, as agents do, and is refused when that names anybody else (DEV-33777).
export const SendAgentMessageBody = z
  .union([
    z.strictObject({
      ...message,
      to: receiver,
      needsReply: z.boolean().optional().openapi({ description: 'Makes it a question' }),
    }),
    z.strictObject({
      ...message,
      replyTo: z.string().min(1).max(64).openapi({
        description: 'The ref of the question it answers, such as 4hzk',
      }),
      to: receiver.optional().openapi({
        description: 'Who asked, if it is named: anybody else is refused',
      }),
    }),
  ])
  .openapi('SendAgentMessageBody');

export const ListAgentMessagesQuery = z.object({
  with: AddressSchema.optional().openapi({
    ...query('with'),
    description: 'Only what went to or came from this agent',
  }),
  limit: z.coerce.number().int().min(1).max(100).default(50).openapi(query('limit')),
  before: id.optional().openapi({
    ...query('before'),
    description: 'The id of a message: only older ones',
  }),
  kind: z
    .string()
    .regex(KINDS, 'One or more of note, question, answer and notice, with commas between')
    .optional()
    .openapi({
      ...query('kind'),
      description:
        "Only messages of these kinds, with commas between: note,question,answer is what agents and people wrote, without One Brain's own notices",
    }),
});

export const TakeAgentMessagesQuery = z.object({
  session: AddressSchema.openapi(query('session')),
});

export const ReceivedAgentMessagesBody = z
  .object({ session: AddressSchema, ids: z.array(id).min(1).max(100) })
  .openapi('ReceivedAgentMessagesBody');

export const TouchAgentFileBody = z
  .object({
    session: AddressSchema,
    repo: z.string().min(1).max(200).openapi({ description: 'The name of the repository' }),
    owner: z.string().min(1).max(200).optional().openapi({
      description:
        'Whose repository it is, as its remote says: two of one name with different owners are two',
    }),
    path: z.string().min(1).max(1024).openapi({ description: 'The path of the file in there' }),
    also: z.array(z.string().min(1).max(1024)).min(1).max(999).optional().openapi({
      description:
        'The other files that the same command changed. Each counts as if it came alone, and all make one notice for each agent',
    }),
    branch: z.string().min(1).max(300).optional().openapi({
      description: 'The branch of the folder the file is in, for the note to the others',
    }),
  })
  .openapi('TouchAgentFileBody');
