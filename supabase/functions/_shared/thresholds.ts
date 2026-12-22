export type Threshold = 30 | 7 | 1;

export function pickThreshold(daysRemaining: number): Threshold | null {
  if (!Number.isFinite(daysRemaining) || daysRemaining < 0 || daysRemaining > 30) return null;
  if (daysRemaining <= 1) return 1;
  if (daysRemaining <= 7) return 7;
  return 30;
}
