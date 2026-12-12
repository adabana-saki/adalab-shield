/**
 * Pure helpers for per-site usage-time tracking and daily time limits.
 *
 * Shared by the background service worker (which owns the stored totals) and
 * the content script (which decides whether a limit blocks the open page).
 * Everything here is side-effect free so it can be unit tested directly.
 *
 * Storage format (unchanged, read by the popup / dashboard / reports):
 *  - TIME_LIMITS_STATE   = TimeLimitsState   (today's per-platform totals)
 *  - TIME_TRACKING_STATE = TimeTrackingState (one DailyTimeRecord per past day)
 */

import type {
  DailyTimeRecord,
  Platform,
  SiteTimeLimit,
  SiteTimeUsage,
  TimeLimitsSettings,
  TimeLimitsState,
} from '@/shared/types';
import type { TimeCheckLimitResult } from '@/shared/types/messages';
import { getPlatformByHostname } from '@/shared/constants/platforms';
import { getLocalDateString } from './date';

/** Upper bound for a single activity report (content reports every ~5s). */
export const MAX_REPORT_MS = 60_000;

/** Default history retention in days (matches the privacy policy). */
export const DEFAULT_RETENTION_DAYS = 90;

/**
 * Full-site platform keys share the site (and therefore the usage counter)
 * with their base platform. A limit configured on either key applies.
 */
const BASE_PLATFORM: Partial<Record<Platform, Platform>> = {
  youtube_full: 'youtube',
  instagram_full: 'instagram',
  tiktok_full: 'tiktok',
};

/** Map a platform key to the key its usage is recorded under. */
export function toTrackedPlatform(platform: Platform): Platform {
  return BASE_PLATFORM[platform] ?? platform;
}

/** Platform whose usage time is recorded for a hostname, or null. */
export function getTrackedPlatformForHostname(
  hostname: string
): Platform | null {
  const config = getPlatformByHostname(hostname.toLowerCase());
  return config ? toTrackedPlatform(config.platform) : null;
}

/** Whether usage time should be recorded at all with these settings. */
export function isUsageTrackingWanted(settings: {
  readonly timeTracking: { readonly enabled: boolean };
  readonly timeLimits: { readonly enabled: boolean };
}): boolean {
  return settings.timeTracking.enabled || settings.timeLimits.enabled;
}

/**
 * Today's view of a stored state: a state from a previous day counts as
 * empty for today (the background archives it on the next write).
 */
export function usageForToday(
  state: TimeLimitsState | undefined | null,
  today: string
): readonly SiteTimeUsage[] {
  if (!state || state.lastResetDate !== today) {
    return [];
  }
  return state.usage;
}

/** Most recent credit time across all platforms (wall-clock ledger). */
export function getLastCreditAt(state: TimeLimitsState): number {
  let last = 0;
  for (const u of state.usage) {
    if (u.lastActiveAt !== null && u.lastActiveAt > last) {
      last = u.lastActiveAt;
    }
  }
  return last;
}

/**
 * Milliseconds that may be credited for a report.
 *
 * Reports from several tabs can never add up to more than the wall-clock time
 * since the previous credit (no double counting when, say, two windows are
 * visible side by side). A single report is also capped at MAX_REPORT_MS.
 */
export function clampCredit(
  reportedMs: number,
  now: number,
  lastCreditAt: number
): number {
  if (!Number.isFinite(reportedMs) || reportedMs <= 0) {
    return 0;
  }
  const capped = Math.min(reportedMs, MAX_REPORT_MS);
  // Clock moved backwards: fall back to the (capped) reported value.
  if (now < lastCreditAt) {
    return Math.round(capped);
  }
  return Math.round(Math.min(capped, now - lastCreditAt));
}

export interface CreditResult {
  readonly state: TimeLimitsState;
  readonly usage: SiteTimeUsage;
  readonly previousMs: number;
  readonly creditedMs: number;
}

/**
 * Add a report to today's state (state must already be for `today`).
 */
export function creditUsage(
  state: TimeLimitsState,
  platform: Platform,
  reportedMs: number,
  now: number,
  today: string
): CreditResult {
  const tracked = toTrackedPlatform(platform);
  const creditedMs = clampCredit(reportedMs, now, getLastCreditAt(state));
  const index = state.usage.findIndex((u) => u.platform === tracked);
  const previousMs = index >= 0 ? state.usage[index]!.usedTodayMs : 0;

  const usage: SiteTimeUsage = {
    platform: tracked,
    usedTodayMs: previousMs + creditedMs,
    lastActiveAt:
      creditedMs > 0 ? now : (state.usage[index]?.lastActiveAt ?? null),
    date: today,
  };

  if (creditedMs === 0) {
    return { state, usage, previousMs, creditedMs };
  }

  const nextUsage =
    index >= 0
      ? state.usage.map((u, i) => (i === index ? usage : u))
      : [...state.usage, usage];

  return {
    state: { usage: nextUsage, lastResetDate: today },
    usage,
    previousMs,
    creditedMs,
  };
}

/**
 * The limit that applies to a platform: the strictest enabled limit set on
 * the platform itself or on its full-site alias.
 */
export function findEffectiveLimit(
  settings: TimeLimitsSettings,
  platform: Platform
): SiteTimeLimit | undefined {
  const tracked = toTrackedPlatform(platform);
  let best: SiteTimeLimit | undefined;
  for (const limit of settings.limits) {
    if (!limit.enabled || toTrackedPlatform(limit.platform) !== tracked) {
      continue;
    }
    if (
      best === undefined ||
      limit.dailyLimitMinutes < best.dailyLimitMinutes
    ) {
      best = limit;
    }
  }
  return best;
}

/** Evaluate a platform's daily limit against the given usage. */
export function evaluateTimeLimit(
  settings: TimeLimitsSettings,
  usage: readonly SiteTimeUsage[],
  platform: Platform
): TimeCheckLimitResult {
  const tracked = toTrackedPlatform(platform);
  const usedMs = usage.find((u) => u.platform === tracked)?.usedTodayMs ?? 0;
  const limit = settings.enabled
    ? findEffectiveLimit(settings, tracked)
    : undefined;

  if (!limit) {
    return {
      platform: tracked,
      limitReached: false,
      usedMs,
      limitMs: 0,
      remainingMs: 0,
      percentUsed: 0,
    };
  }

  const limitMs = Math.max(0, limit.dailyLimitMinutes) * 60_000;
  return {
    platform: tracked,
    limitReached: usedMs >= limitMs,
    usedMs,
    limitMs,
    remainingMs: Math.max(0, limitMs - usedMs),
    percentUsed: limitMs > 0 ? Math.min(100, (usedMs / limitMs) * 100) : 100,
  };
}

/** Platforms whose daily limit is used up. */
export function getExceededPlatforms(
  settings: TimeLimitsSettings,
  usage: readonly SiteTimeUsage[]
): Platform[] {
  if (!settings.enabled) {
    return [];
  }
  const platforms = new Set(
    settings.limits.map((l) => toTrackedPlatform(l.platform))
  );
  return [...platforms].filter(
    (p) => evaluateTimeLimit(settings, usage, p).limitReached
  );
}

/** Whether a total moved from below `thresholdMs` to at/above it. */
export function crossedThreshold(
  previousMs: number,
  nextMs: number,
  thresholdMs: number
): boolean {
  return thresholdMs > 0 && previousMs < thresholdMs && nextMs >= thresholdMs;
}

/** Oldest date (YYYY-MM-DD) kept for a retention period. */
export function getRetentionCutoff(
  retentionDays: number,
  now: Date = new Date()
): string {
  const days =
    Number.isFinite(retentionDays) && retentionDays > 0
      ? Math.floor(retentionDays)
      : DEFAULT_RETENTION_DAYS;
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - days);
  return getLocalDateString(cutoff);
}

/** Drop records older than the retention period; newest first. */
export function pruneHistory(
  history: readonly DailyTimeRecord[],
  retentionDays: number,
  now: Date = new Date()
): DailyTimeRecord[] {
  const cutoff = getRetentionCutoff(retentionDays, now);
  return history
    .filter((r) => r.date >= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** Build a daily record from a day's usage (null when nothing was used). */
export function toDailyRecord(state: TimeLimitsState): DailyTimeRecord | null {
  const byPlatform: Partial<Record<Platform, number>> = {};
  let totalMs = 0;
  for (const u of state.usage) {
    if (u.usedTodayMs <= 0) {
      continue;
    }
    byPlatform[u.platform] = (byPlatform[u.platform] ?? 0) + u.usedTodayMs;
    totalMs += u.usedTodayMs;
  }
  return totalMs > 0
    ? { date: state.lastResetDate, byPlatform, totalMs }
    : null;
}

/**
 * Archive a finished day into the history (replacing any record for that
 * date, so archiving twice never double counts) and apply retention.
 */
export function archiveDay(
  history: readonly DailyTimeRecord[],
  finished: TimeLimitsState,
  retentionDays: number,
  now: Date = new Date()
): DailyTimeRecord[] {
  const record = toDailyRecord(finished);
  const rest = record
    ? history.filter((r) => r.date !== record.date)
    : [...history];
  return pruneHistory(record ? [...rest, record] : rest, retentionDays, now);
}

/**
 * History plus today's live record (for reports), newest first.
 */
export function historyWithToday(
  history: readonly DailyTimeRecord[],
  today: TimeLimitsState,
  retentionDays: number,
  days?: number,
  now: Date = new Date()
): DailyTimeRecord[] {
  const record = toDailyRecord(today);
  let merged = record
    ? [...history.filter((r) => r.date !== record.date), record]
    : [...history];
  if (days !== undefined && days > 0) {
    const cutoff = getRetentionCutoff(days, now);
    merged = merged.filter((r) => r.date >= cutoff);
  }
  return pruneHistory(merged, retentionDays, now);
}
