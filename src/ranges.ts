// The date-range presets behind the From/To chips, shared by the toolbar (which
// renders and highlights them) and App (which persists the choice). Kept in one
// place so the chip list, the "which chip is active" rule and the restore logic
// can't disagree.

import { toIsoDate } from "./api";

export const RANGES: ReadonlyArray<{ label: string; days: number }> = [
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
  { label: "1y", days: 365 },
  { label: "2y", days: 730 },
  { label: "3y", days: 1095 },
  { label: "4y", days: 1460 },
  { label: "5y", days: 1825 },
  { label: "10y", days: 3650 },
];

/** Default span on a first run: three years back through today. */
export const DEFAULT_RANGE_DAYS = 1095;

/** YYYY-MM-DD for `days` ago in local time; `isoDaysAgo(0)` is today. */
export function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return toIsoDate(d);
}

/**
 * The preset the current range corresponds to, or null when it's custom. A
 * preset matches only if it ends today, so hand-editing either date makes the
 * range custom — which is what de-highlights the chip.
 */
export function activeRangeDays(startIso: string, endIso: string): number | null {
  if (endIso !== isoDaysAgo(0)) return null;
  return RANGES.find((r) => isoDaysAgo(r.days) === startIso)?.days ?? null;
}

export function isIsoDate(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T00:00:00`).getTime());
}
