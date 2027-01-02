import type { Env, ModelEndpoint } from '@onebrain/core';
import type { Db, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopState } from '../loop/guard.ts';
import { thresholds } from '../loop/thresholds.ts';
import { endpointWithoutKey } from '../models/chain.ts';
import { findEndpoint } from '../models/endpoints.ts';
import type { LoopDeps } from '../types.ts';

/** A calibration: the verifier's precision on `items` labeled items. */
export type Measured = { precision: number; items: number };
/** What a calibration is read with: the loop's connection, or the API's transaction. */
export type CalibrationDeps = { db: Db | Tx; env: Env };

/**
 * The newest calibration the worker recorded for this endpoint and its model (verifier_calibrations,
 * calibrateVerifiers), or null. A row for another model of the same name does not count: the
 * operator changed what the endpoint runs.
 */
export async function recordedCalibration(
  db: Db | Tx,
  endpoint: Pick<ModelEndpoint, 'name' | 'model'>,
): Promise<(Measured & { measuredAt: Date }) | null> {
  const [row] = await db.execute<{ precision: number; items: number; measured_at: string | Date }>(
    sql`select precision, items, measured_at from verifier_calibrations
        where endpoint = ${endpoint.name} and model = ${endpoint.model}
        order by measured_at desc limit 1`,
  );
  return row
    ? {
        precision: Number(row.precision),
        items: Number(row.items),
        measuredAt: new Date(row.measured_at),
      }
    : null;
}

/**
 * This endpoint's calibration as a verifier, or null when it has none. A `verifier` an operator
 * set on the endpoint's entry in MODEL_ENDPOINTS wins, so a person can override; otherwise the
 * newest calibration the worker recorded (recordedCalibration). An endpoint that is not on the
 * server's list has none.
 */
async function calibrationOf(
  deps: CalibrationDeps,
  endpointName: string,
): Promise<Measured | null> {
  const entry = findEndpoint(deps.env, endpointName);
  if (!entry) return null;
  return entry.verifier ?? (await recordedCalibration(deps.db, entry));
}

/**
 * True when this endpoint's calibration as a verifier (calibrationOf) is at or above the thresholds
 * (S-tier D8): precision at least verifierMinPrecision on at least verifierMinItems labeled items.
 */
export async function isCalibrated(deps: CalibrationDeps, endpointName: string): Promise<boolean> {
  const verifier = await calibrationOf(deps, endpointName);
  if (!verifier) return false;
  const t = thresholds(deps.env);
  return verifier.precision >= t.verifierMinPrecision && verifier.items >= t.verifierMinItems;
}

/**
 * The endpoint a verifier call of this workspace would go to now, or null: the entry MODEL_BY_KIND
 * names for `verify` first, as the call itself (callModelWithMeta), so the worker measures the
 * entry the verdicts come from. No key is read.
 */
export function verifierEndpoint(deps: LoopDeps, state: LoopState): ModelEndpoint | null {
  return endpointWithoutKey(deps, state, { jobKind: 'verify' });
}
