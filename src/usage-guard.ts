import type { UsageSnapshot, UsageWindow } from "./usage.ts";

/** Unknown reset times are only evidence of a recent observation, not a live quota. */
export const UNKNOWN_RESET_MAX_AGE_MS = 15 * 60 * 1000;

export interface GuardHit {
  provider: string;
  threshold: number;
  window: UsageWindow;
}

/** Use only the selected provider and a still-current observation. Never estimate an absent quota. */
export function quotaGuardHit(snapshots: readonly UsageSnapshot[], provider: string | undefined, threshold: number | null, now: number): GuardHit | undefined {
  if (!provider || threshold === null || !Number.isInteger(threshold) || threshold < 1 || threshold > 100) return;
  const snapshot = snapshots.filter((s) => s.provider === provider && Number.isFinite(s.fetchedAt) && s.fetchedAt <= now)
    .sort((a, b) => b.fetchedAt - a.fetchedAt)[0];
  if (!snapshot) return;
  const candidates = snapshot.windows.filter((w) => Number.isFinite(w.usedPercent) && w.usedPercent >= threshold &&
    (w.resetAt === null ? now - snapshot.fetchedAt < UNKNOWN_RESET_MAX_AGE_MS : Number.isFinite(w.resetAt) && w.resetAt > now));
  const window = candidates.sort((a, b) => b.usedPercent - a.usedPercent)[0];
  if (window) return { provider, threshold, window };
}
