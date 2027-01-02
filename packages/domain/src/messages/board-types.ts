import type { AgentHarness, MessageKind } from './types.ts';

// The shapes of the message board: what its routes answer. apps/api/src/schemas/message-board.ts mirrors
// them, docs/agent-board.md says where each screen value comes from. Times are ISO 8601 UTC.

export type BoardPerson = { id: string; name: string; me: boolean };

/** A job: an AI session somebody started, with every session and sub-agent below it. */
export type BoardJob = {
  id: string;
  /**
   * Short name, one to three words, never empty: without a summary the first words of its task, else its
   * address. Somebody else's under an access rule: "A job of <person>".
   */
  label: string;
  /** What it works on, one line. null when its task may not be shown and nothing was written yet. */
  title: string | null;
  person: string;
  state: 'running' | 'done';
  startedAt: string;
  endedAt: string | null;
  lastAt: string;
  /** How it stands, a few words. null before its first summary. */
  now: string | null;
  helpers: number;
  /** The newest talk of this job that needs the reader. */
  needs: string | null;
};

/** An agent named on the page. A lead is the top session of its job, any other is a helper. */
export type BoardAgent = {
  id: string;
  address: string;
  name: string;
  lead: boolean;
  job: string;
  /** Nothing gets to it any more. Left out while it runs. */
  ended?: true;
};

/**
 * Every person and job id in an answer is named here once: a leaver as "Someone who left", a job the reader
 * may not read but whose agent is in a talk they may, by its person alone.
 */
export type BoardNames = { people: BoardPerson[]; jobs: BoardJob[] };

export type TalkState = 'open' | 'waiting' | 'settled';

export type BoardTalk = {
  id: string;
  state: TalkState | 'needs'; // no talk is `needs`: the answer keeps the word
  /** Since when it is in that state. */
  stateAt: string;
  /** The outcome in one sentence. Without one the reader may see, the first line of its first message. null when that was deleted. */
  title: string | null;
  /** One or two sentences more. */
  detail: string | null;
  /** The jobs in it, the one that started it first. */
  jobs: string[];
  messages: number;
  firstAt: string;
  lastAt: string;
  /** Only while state is needs. */
  ask: BoardAsk | null;
  starred: boolean;
  /** Something in it is newer than what the reader opened. */
  unread: boolean;
  /** The reader took it off the list. A newer message brings it back. */
  done: boolean;
};
export type BoardAsk = {
  /** The person it needs. Not always the reader. */
  person: string;
  why: 'unanswered' | 'disagreement' | 'approval';
  question: string | null;
  /** Two or three answers to pick from, or none. */
  options: string[];
};

/**
 * One page, newest first. `count`: how many the reader may read, up to 99; `more` when there are more
 * ("99+"). `nextCursor` null on the last page.
 */
export type BoardList<T> = { data: T[]; count: number; more: boolean; nextCursor: string | null };

/** The routine notes of one job, as one line. */
export type BoardNotesLine = {
  job: string;
  notes: number;
  lastAt: string;
  /** The job's summary as plain text, null before its first. */
  text: string | null;
};

/** The first screen. `people` also names everyone who has a job on the board, so the page can offer them as a filter. */
export type Board = {
  /** The time the paragraph on top starts at: when the reader last looked, and a day ago when they never did. */
  since: string;
  /** Whether they ever looked before this visit. */
  looked: boolean;
  /**
   * Said while older messages are still judged, so those of others are missing. null when none is, and for an
   * agent. The same for every person, naming no message.
   */
  olderMessages: string | null;
  needs: BoardList<BoardTalk>;
  waiting: BoardList<BoardTalk>;
  between: BoardList<BoardTalk>;
  inside: BoardList<BoardTalk>;
  notes: BoardList<BoardNotesLine>;
  starred: { count: number; more: boolean };
} & BoardNames;

/** Text with links in it: one part after the other. A part links to a talk, to a job, or to nothing. */
export type BoardPart = { text: string; talk?: string; job?: string };

export type BoardMessage = {
  id: string;
  kind: MessageKind;
  /** The agent that wrote it. null for a notice from One Brain and for a person's own words. */
  from: string | null;
  /** The person who wrote it on the board. */
  person: string | null;
  /** The agents it went to: more than one when the same words went to several. */
  to: string[];
  /** Of the same words to several, when the last of them went out. */
  at: string;
  /** null once the text was deleted. */
  text: string | null;
};

/**
 * An agent without a person's words. checking: gets them within seconds or never. kept: an access rule keeps
 * them. unchecked: the rules could not be checked, so not sent. ended: ended or unreachable. Nothing about a
 * rule is told.
 */
export type BoardMissing = { agent: string; state: 'checking' | 'kept' | 'unchecked' | 'ended' };

/** How many agents have a person's words, wait for their check against the access rules, and did not get them. */
export type BoardSent = { sent: number; checking: number; refused: number };

/** One of the reader's own answers in a talk that not every agent has. Only while an access rule is on, or one was. */
export type BoardAnswer = BoardSent & {
  /**
   * The answer's id, as POST .../answer takes it: the same request says what became of the words. null for
   * one from before ids were kept.
   */
  id: string | null;
  /** The words, only while no agent has them: until then no message holds them. null once they were deleted. */
  text?: string | null;
  /** The message in `messages` that holds the words for the agents that have them. null when none has them yet, or that message is on another page. */
  message: string | null;
  /** When the person sent them. */
  at: string;
  /**
   * Each agent of `checking` and `refused`, oldest first; `agents` names those still visible. `again`: the
   * same words went to it once more, so their outcome is there.
   */
  missing: (BoardMissing & { again?: true })[];
};

export type BoardTalkPage = {
  talk: BoardTalk;
  /** The newest 200, oldest first. */
  messages: BoardMessage[];
  /** Give it as `cursor` for the 200 before. */
  olderCursor: string | null;
  agents: BoardAgent[];
  /**
   * Only for their writer, while a rule is on or was removed: their answers among these messages that not
   * every agent has.
   */
  answers?: BoardAnswer[];
} & BoardNames;

export type BoardHelper = {
  agent: string;
  state: 'running' | 'done';
  /** The last thing it wrote that the reader may read. */
  last: { text: string | null; at: string } | null;
};
export type BoardJobPage = {
  job: BoardJob;
  /** The talk `job.needs` names, whole. */
  needs: BoardTalk | null;
  summary: BoardPart[];
  /**
   * How many messages the summary rests on. null without one, and for a workspace agent unless the summary is
   * for everybody, as a person's count includes what it may not know of.
   */
  summaryMessages: number | null;
  messages: number;
  notes: number;
  lastNoteAt: string | null;
  /** How to open the session. Only for the reader's own job. */
  open: { harness: AgentHarness; session: string } | null;
  helpers: BoardHelper[];
  talks: BoardList<BoardTalk>;
  agents: BoardAgent[];
} & BoardNames;

/** `count` and `more` are of the notes this request asks for: one helper's when `agent` is given. */
export type BoardNotesPage = BoardList<BoardMessage> & { agents: BoardAgent[] } & BoardNames;

export type BoardBrief = {
  /** writing: ask again in 2 seconds. none: nothing to say, or no model to say it. */
  state: 'ready' | 'writing' | 'none';
  since: string;
  text: BoardPart[];
  /** How many messages it rests on. */
  messages: number;
};

/** A piece of a text around what matched. `marks` are [start, end) in `text`, in UTF-16 units, in order. */
export type BoardPiece = { text: string; marks: [number, number][] };
export type BoardFound<T> = { data: T[]; more: boolean };
export type BoardSearch = {
  found: {
    /** `at`: when the message that matched was written. For what it is called, its last message then. */
    /** `notice`: the piece is from a notice, so One Brain's own words. Any other is what somebody typed. */
    talks: BoardFound<{ talk: BoardTalk; at: string; piece: BoardPiece; notice?: true }>;
    /** `notes`: how many routine notes the job has. */
    jobs: BoardFound<{ job: string; notes: number; at: string; piece: BoardPiece }>;
    notes: BoardFound<{ note: BoardMessage; job: string; piece: BoardPiece }>;
  };
  agents: BoardAgent[];
} & BoardNames;
