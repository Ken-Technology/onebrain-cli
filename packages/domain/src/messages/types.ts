import type {
  AGENT_HARNESSES,
  AGENT_SESSION_STATES,
  MESSAGE_KINDS,
  MESSAGE_STATES,
} from '@onebrain/db';

export type AgentHarness = (typeof AGENT_HARNESSES)[number];
export type AgentSessionState = (typeof AGENT_SESSION_STATES)[number];
export type MessageKind = (typeof MESSAGE_KINDS)[number];
/** Who another agent is to the one that asks. yours: another agent of the same person. */
export type AgentRelation =
  | 'self'
  | 'orchestrator'
  | 'sub_agent'
  | 'sibling'
  | 'yours'
  | 'teammate';

export type SessionInput = {
  harness: AgentHarness;
  /** the AI client's own session id */
  session: string;
  /** the client's id of a sub-agent inside it */
  agent?: string | undefined;
  /** the address of its orchestrator */
  parent?: string | undefined;
  repo?: string | undefined;
  branch?: string | undefined;
  task?: string | undefined;
  private?: boolean | undefined;
  state: AgentSessionState;
};

export type SessionCard = {
  address: string;
  orchestrator: string | null;
  /** What to tell the agent once, about 150 tokens. */
  intro: string;
};

export type AgentLine = {
  address: string;
  relation: AgentRelation;
  /** the person's name; null for the caller's own person */
  who: string | null;
  harness: AgentHarness;
  repo: string | null;
  branch: string | null;
  task: string | null;
  /**
   * The files among the find's words that it changed: why it was found. Left out when its fields alone fit.
   */
  files?: string[];
  state: AgentSessionState;
  orchestrator: string | null;
  /** When it was last seen. For a fixed address that never called: when it got the address. */
  seenAt: string;
  /** A fixed address: there between calls, messages wait for it, nothing wakes it. */
  fixed?: boolean;
  /** Only with `fixed`: its last call, null while it never called. */
  calledAt?: string | null;
  /**
   * A pool: an address these members the reader can write to stand behind; a question goes to one of them.
   */
  pool?: {
    address: string;
    /** Whether the pool gives it a task now. */
    takes: boolean;
    /** Questions that have their turn, and those that wait in line. */
    open: number;
    waiting: number;
  }[];
  /** Only for the tool `message` asked with words: nobody fits all of them, this one fits most. */
  nearest?: boolean;
};

export type SendInput = {
  /** the sender's address */
  from: string;
  text: string;
  /** The command that sends it runs in a folder marked private (onebrain message says so). */
  private?: boolean | undefined;
  /** Not from the tool, whose sender a hook writes: any agent of that session can have sent it. */
  byTerminal?: boolean | undefined;
} & (
  | {
      /** an address, orchestrator or sub-agents */
      to: string;
      needsReply?: boolean | undefined;
    }
  | {
      replyTo: string;
      /** Who asked, named as well: an agent does that (DEV-33777). Anybody else is refused. */
      to?: string | undefined;
    }
);

export type SentMessage = {
  id: string;
  /** The address it was written to: for a pool the pool's, with `member`. */
  to: string;
  /** Only for a message to a pool (DEV-34831): the address of the member that got it. */
  member?: string;
  state: 'sent' | 'checking';
  ref: string | null;
  /** Only for an answer to an agent that has ended: that nobody reads it there, and who is left. */
  note?: string;
};

/** One message as the line and a client with no hooks get it. */
export type IncomingMessage = {
  id: string;
  /** the receiving address */
  to: string;
  /** the client's id of the receiving sub-agent, '' for the session itself */
  agent: string;
  kind: MessageKind;
  /** whether it starts an idle agent */
  wake: boolean;
  /** the words to put in front of the agent, complete */
  show: string;
  sentAt: string;
};

export type LoggedMessage = {
  id: string;
  kind: MessageKind;
  /** null for a notice, for a person's own words, and for a session the reader may not see: it turned private since */
  from: string | null;
  fromWho: string | null;
  /** null for a session the reader may not see: it turned private since */
  to: string | null;
  toWho: string;
  /** null once it was deleted */
  text: string | null;
  state: (typeof MESSAGE_STATES)[number];
  replyTo: string | null;
  sentAt: string;
};
