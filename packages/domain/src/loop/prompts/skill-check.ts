import type { VerifyInput } from './verify.ts';

/** What the skill check reads (S-tier D2). Task 09 owns this type. */
export type SkillCheckInput = {
  /** The skill file the change is for. */
  path: string;
  /** Its proposed text. */
  body: string;
  /** Recent captured sessions that used the skill, newest first, already cut. */
  sessions: string[];
  /** What the cited memories say, with their quotes. */
  memories: string[];
};

const BODY_CHARS = 12_000;
const MAX_SESSIONS = 5;

/**
 * The verifier input that asks whether a skill holds: would an agent that follows this text do
 * what the sessions show works, and does the text say only what the memories support? One claim
 * (the text), its quotes the memories, and the sessions as context. A change that cites no memory
 * (an agent's or an AI client's write) has the sessions as its quotes: D2 reads both, and the
 * verifier counts only quotes. With neither, it has no quote and is not supported.
 */
export function skillCheckInput(input: SkillCheckInput): VerifyInput {
  const sessions = input.sessions.slice(0, MAX_SESSIONS);
  return {
    subject: 'skill',
    path: input.path,
    claims: [
      {
        claim: `An agent should follow this skill as written:\n${input.body.slice(0, BODY_CHARS)}`,
        quotes: input.memories.length > 0 ? input.memories : sessions,
      },
    ],
    context: sessions,
  };
}
