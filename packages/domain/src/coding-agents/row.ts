import type { AGENT_SCOPES } from '@onebrain/db';
import { z } from 'zod';

/** One thing that can be done with the coding agents: the MCP tool, the REST route and the command. */
export type AgentOperation = {
  tool: string; // the MCP tool's name
  op: string; // its name over the bridge, and in the route's path
  commands: readonly string[]; // what it is after `onebrain agents`
  scope: (typeof AGENT_SCOPES)[number];
  change: boolean; // whether it changes something: it then takes an idempotency_key
  /** Of one that changes something and has an `action`: the actions that only read. */
  readActions: readonly string[];
  /** Whether it may end or replace something that is there, and does not only add to it. */
  destructive: boolean;
  /** Whether a second call that says the same changes nothing more. */
  idempotent: boolean;
  help: string; // one line
  input: z.ZodObject;
  /** The fields its answer is known to have, and what each is. Their form is the coding agents' own. */
  answer: Readonly<Record<string, string>>;
  limitMs: number; // how long the server waits for the answer
};

/** An operation as reads.ts and changes.ts write it down. */
export type Row = Pick<AgentOperation, 'commands' | 'help' | 'answer'> &
  Partial<Pick<AgentOperation, 'limitMs' | 'readActions' | 'destructive' | 'idempotent'>> & {
    input: z.ZodRawShape;
  };

/**
 * An unknown field is refused, never dropped: a start with a misspelled `allowed_boxes` would run on any
 * server.
 */
export const row = ({
  input,
  change,
  readActions = [],
  destructive = false,
  idempotent = !change,
  ...said
}: Row &
  Omit<
    AgentOperation,
    'input' | 'readActions' | 'destructive' | 'idempotent'
  >): AgentOperation => ({
  ...said,
  change,
  readActions,
  destructive,
  idempotent,
  input: z.strictObject(input),
});
