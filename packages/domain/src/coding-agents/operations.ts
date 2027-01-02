import { ADMINS, CONTROLS } from './changes.ts';
import { READS } from './reads.ts';
import type { AgentOperation } from './row.ts';

/**
 * Each operation once: the MCP tools, the REST routes and `onebrain agents` are made from this list. The
 * coding agents refuse a name they do not know.
 */
export const AGENT_OPERATIONS: readonly AgentOperation[] = [...READS, ...CONTROLS, ...ADMINS];

const byOp = new Map(AGENT_OPERATIONS.map((operation) => [operation.op, operation]));
export const agentOperation = (op: string): AgentOperation | undefined => byOp.get(op);

/** Whether a call changes something: not every action of an operation that can does. */
export const changesSomething = (
  { change, readActions }: AgentOperation,
  input: Record<string, unknown>,
): boolean => change && !readActions.some((action) => action === input.action);
