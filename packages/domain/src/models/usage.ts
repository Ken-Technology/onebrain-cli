import { log, type ModelEndpoint, type ModelUsage } from '@onebrain/core';
import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { LoopDeps, ModelJobKind } from '../types.ts';
import { findEndpoint } from './endpoints.ts';

export type UsageRow = {
  workspaceId: string;
  jobKind: ModelJobKind;
  endpoint: string;
  model: string;
  charsRead: number;
  usage: ModelUsage;
  batch: boolean;
};
export type UsageTotals = {
  calls: number;
  charsRead: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costMicroUsd: number;
};

/** Micro-dollars in one cent. */
export const MICRO_USD_PER_CENT = 10_000;
/**
 * What a provider may call its model and still be stored as such: a name, never a sentence. It may
 * start with @, as Cloudflare Workers AI's names do (@cf/mistralai/...).
 */
const MODEL_NAME = /^(?=.{1,100}$)@?[\w.:/-]+$/;
/** The largest value an integer column holds; openai.ts reads a larger count as missing too. */
const MAX_COUNT = 2_147_483_647;

/** A count from a provider's answer: a whole number from 0 to MAX_COUNT. Anything else counts as 0. */
const whole = (value: number): number => {
  const n = Math.floor(value);
  return Number.isFinite(n) && n > 0 && n <= MAX_COUNT ? n : 0;
};

/** The first instant of the calendar month of `now`, in UTC. */
export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
const nextMonthStart = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

/**
 * Spent micro-dollars as whole cents, the way money is read: to the nearest cent, and less than one is
 * 1, not nothing. Always up, 1.04 cents read as "$0.02 spent of a cap of $0.01".
 */
export const centsOf = (microUsd: number): number =>
  microUsd > 0 ? Math.max(1, Math.round(microUsd / MICRO_USD_PER_CENT)) : 0;

/**
 * The list-price cost of one call in micro-dollars, rounded up. Prices are USD per million tokens,
 * so tokens times price is micro-dollars. inputTokens counts every input token, cachedTokens the
 * part served from the cache. A batch item costs batchFactor (default 1) times as much.
 */
export function costMicroUsd(endpoint: ModelEndpoint, usage: ModelUsage, batch: boolean): number {
  const { input, cachedInput, output, batchFactor = 1 } = endpoint.prices;
  const inputTokens = whole(usage.inputTokens);
  const cached = Math.min(whole(usage.cachedTokens), inputTokens);
  const raw =
    ((inputTokens - cached) * input + cached * cachedInput + whole(usage.outputTokens) * output) *
    (batch ? batchFactor : 1);
  // Up to the next whole micro-dollar, but not on float noise: 100 * 0.07 is 7.000000000000001.
  return Math.max(0, Math.ceil(raw - 1e-6));
}

/**
 * One model_usage row for one call or batch item, in the caller's transaction (withLoop: the row's
 * workspace must be the transaction's); it opens none, so task 07's row commits or rolls back with
 * its batch job. Numbers only: a model name that is not a plain name is stored as unknown. The row
 * and nothing else: settleCall in call.ts lifts an endpoint pause. No audit event: it serves no
 * caller and changes no content.
 */
export async function recordUsage(tx: Tx, deps: LoopDeps, row: UsageRow): Promise<void> {
  const entry = findEndpoint(deps.env, row.endpoint);
  if (!entry) {
    log.warn('Model usage for an endpoint not on the list; its cost is counted as 0', {
      endpoint: row.endpoint,
    });
  }
  const inputTokens = whole(row.usage.inputTokens);
  const cachedTokens = Math.min(whole(row.usage.cachedTokens), inputTokens);
  const outputTokens = whole(row.usage.outputTokens);
  const cost = entry
    ? costMicroUsd(entry, { inputTokens, cachedTokens, outputTokens }, row.batch)
    : 0;
  await tx.execute(sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             cached_tokens, output_tokens, cost_microusd, batch, at)
    values (${row.workspaceId}, ${row.jobKind}, ${row.endpoint},
            ${MODEL_NAME.test(row.model) ? row.model : 'unknown'}, ${whole(row.charsRead)},
            ${inputTokens}, ${cachedTokens}, ${outputTokens}, ${cost}, ${row.batch},
            ${deps.now().toISOString()}::timestamptz)`);
}

type TotalsRow = Record<keyof UsageTotals, string | number>;

/** A UTC day as Postgres reads a date: YYYY-MM-DD. */
const utcDay = (instant: Date) => instant.toISOString().slice(0, 10);

/**
 * The statement monthUsage runs: the month's days of model_usage_days, the sums of model_usage by
 * UTC day and job kind that its triggers keep exact (sql/301-model-usage-days.sql). At most 31
 * days of each job kind, read by the table's key, however many calls the month had.
 */
export function monthUsageQuery(workspaceId: string, now: Date): SQL {
  return sql`
    select coalesce(sum(calls), 0) as "calls", coalesce(sum(chars_read), 0) as "charsRead",
           coalesce(sum(input_tokens), 0) as "inputTokens",
           coalesce(sum(cached_tokens), 0) as "cachedTokens",
           coalesce(sum(output_tokens), 0) as "outputTokens",
           coalesce(sum(cost_microusd), 0) as "costMicroUsd"
    from model_usage_days
    where workspace_id = ${workspaceId}
      and day >= ${utcDay(monthStart(now))}::date
      and day < ${utcDay(nextMonthStart(now))}::date`;
}

/**
 * The workspace's usage in the calendar month (UTC) of `now`: the totals of its model_usage rows,
 * read from their day sums (monthUsageQuery). Readable as onebrain_loop or as an admin.
 */
export async function monthUsage(
  tx: Tx,
  workspaceId: string,
  now: Date = new Date(),
): Promise<UsageTotals> {
  const [totals] = await tx.execute<TotalsRow>(monthUsageQuery(workspaceId, now));
  // Postgres sums are bigint or numeric, which arrive as strings.
  return {
    calls: Number(totals?.calls ?? 0),
    charsRead: Number(totals?.charsRead ?? 0),
    inputTokens: Number(totals?.inputTokens ?? 0),
    cachedTokens: Number(totals?.cachedTokens ?? 0),
    outputTokens: Number(totals?.outputTokens ?? 0),
    costMicroUsd: Number(totals?.costMicroUsd ?? 0),
  };
}
