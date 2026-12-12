/**
 * Unit tests for the pure usage-time / time-limit helpers
 */

import { describe, it, expect } from 'vitest';
import type {
  DailyTimeRecord,
  TimeLimitsSettings,
  TimeLimitsState,
} from '@/shared/types';
import {
  MAX_REPORT_MS,
  archiveDay,
  clampCredit,
  creditUsage,
  crossedThreshold,
  evaluateTimeLimit,
  findEffectiveLimit,
  getExceededPlatforms,
  getTrackedPlatformForHostname,
  historyWithToday,
  isUsageTrackingWanted,
  pruneHistory,
  toTrackedPlatform,
  usageForToday,
} from '@/shared/utils/timeUsage';

const TODAY = '2026-12-13';
const NOW = new Date(2026, 11, 13, 12, 0, 0);

const empty = (date = TODAY): TimeLimitsState => ({
  usage: [],
  lastResetDate: date,
});

const limits = (
  overrides: Partial<TimeLimitsSettings> = {}
): TimeLimitsSettings => ({
  enabled: true,
  limits: [{ platform: 'youtube', dailyLimitMinutes: 10, enabled: true }],
  warningThresholdPercent: 80,
  blockWhenLimitReached: true,
  ...overrides,
});

describe('platform mapping', () => {
  it('maps hostnames to the platform usage is recorded under', () => {
    expect(getTrackedPlatformForHostname('www.youtube.com')).toBe('youtube');
    expect(getTrackedPlatformForHostname('m.youtube.com')).toBe('youtube');
    expect(getTrackedPlatformForHostname('x.com')).toBe('twitter');
    expect(getTrackedPlatformForHostname('www.reddit.com')).toBe('reddit');
    expect(getTrackedPlatformForHostname('example.com')).toBeNull();
  });

  it('folds full-site keys into their base platform', () => {
    expect(toTrackedPlatform('youtube_full')).toBe('youtube');
    expect(toTrackedPlatform('tiktok_full')).toBe('tiktok');
    expect(toTrackedPlatform('reddit')).toBe('reddit');
  });

  it('tracks when either reports or limits are on', () => {
    const s = (tracking: boolean, limit: boolean) => ({
      timeTracking: { enabled: tracking },
      timeLimits: { enabled: limit },
    });
    expect(isUsageTrackingWanted(s(true, false))).toBe(true);
    expect(isUsageTrackingWanted(s(false, true))).toBe(true);
    expect(isUsageTrackingWanted(s(false, false))).toBe(false);
  });
});

describe('clampCredit', () => {
  it('credits the reported time when enough wall-clock time passed', () => {
    expect(clampCredit(5000, 100_000, 90_000)).toBe(5000);
  });

  it('never credits more than the wall-clock time since the last credit', () => {
    // Two tabs reporting 5s each within 1s: the second gets only 1s.
    expect(clampCredit(5000, 101_000, 100_000)).toBe(1000);
    expect(clampCredit(5000, 100_000, 100_000)).toBe(0);
  });

  it('caps a single report and ignores invalid values', () => {
    expect(clampCredit(10 * 60_000, 1e12, 0)).toBe(MAX_REPORT_MS);
    expect(clampCredit(-5, 1e12, 0)).toBe(0);
    expect(clampCredit(Number.NaN, 1e12, 0)).toBe(0);
  });

  it('tolerates the clock moving backwards', () => {
    expect(clampCredit(3000, 50_000, 100_000)).toBe(3000);
  });
});

describe('creditUsage', () => {
  it('adds time to a new platform entry', () => {
    const r = creditUsage(empty(), 'reddit', 5000, 1_000_000, TODAY);
    expect(r.creditedMs).toBe(5000);
    expect(r.previousMs).toBe(0);
    expect(r.state.usage).toEqual([
      {
        platform: 'reddit',
        usedTodayMs: 5000,
        lastActiveAt: 1_000_000,
        date: TODAY,
      },
    ]);
  });

  it('accumulates on an existing entry and records full-site under base', () => {
    const first = creditUsage(empty(), 'youtube', 5000, 1_000_000, TODAY);
    const second = creditUsage(
      first.state,
      'youtube_full',
      5000,
      1_010_000,
      TODAY
    );
    expect(second.state.usage).toHaveLength(1);
    expect(second.usage.usedTodayMs).toBe(10_000);
    expect(second.previousMs).toBe(5000);
  });

  it('does not double count overlapping reports from several tabs', () => {
    let state = empty();
    let now = 1_000_000;
    // Seed so lastCreditAt is known.
    state = creditUsage(state, 'reddit', 1000, now, TODAY).state;
    // 10 seconds of wall clock, two tabs each claim 10s.
    now += 10_000;
    state = creditUsage(state, 'reddit', 10_000, now, TODAY).state;
    state = creditUsage(state, 'twitch', 10_000, now + 50, TODAY).state;
    const total = state.usage.reduce((s, u) => s + u.usedTodayMs, 0);
    expect(total).toBe(1000 + 10_000 + 50);
  });

  it('leaves the state untouched when nothing is credited', () => {
    const base = creditUsage(empty(), 'reddit', 1000, 1_000_000, TODAY).state;
    const r = creditUsage(base, 'reddit', 1000, 1_000_000, TODAY);
    expect(r.creditedMs).toBe(0);
    expect(r.state).toBe(base);
  });
});

describe('time limits', () => {
  const usage = (ms: number) => [
    {
      platform: 'youtube' as const,
      usedTodayMs: ms,
      lastActiveAt: 1,
      date: TODAY,
    },
  ];

  it('reports a reached limit', () => {
    const r = evaluateTimeLimit(limits(), usage(10 * 60_000), 'youtube');
    expect(r.limitReached).toBe(true);
    expect(r.remainingMs).toBe(0);
    expect(r.percentUsed).toBe(100);
  });

  it('reports remaining time below the limit', () => {
    const r = evaluateTimeLimit(limits(), [], 'youtube');
    expect(r.limitReached).toBe(false);
    expect(r.limitMs).toBe(600_000);
    expect(r.remainingMs).toBe(600_000);
  });

  it('ignores disabled limits and disabled feature', () => {
    expect(
      evaluateTimeLimit(limits({ enabled: false }), usage(3_600_000), 'youtube')
        .limitReached
    ).toBe(false);
    const off = limits({
      limits: [{ platform: 'youtube', dailyLimitMinutes: 1, enabled: false }],
    });
    expect(
      evaluateTimeLimit(off, usage(3_600_000), 'youtube').limitReached
    ).toBe(false);
  });

  it('applies the strictest limit across platform and full-site alias', () => {
    const s = limits({
      limits: [
        { platform: 'youtube', dailyLimitMinutes: 60, enabled: true },
        { platform: 'youtube_full', dailyLimitMinutes: 15, enabled: true },
      ],
    });
    expect(findEffectiveLimit(s, 'youtube')?.dailyLimitMinutes).toBe(15);
    expect(getExceededPlatforms(s, usage(15 * 60_000))).toEqual(['youtube']);
    expect(getExceededPlatforms(s, usage(14 * 60_000))).toEqual([]);
  });

  it('detects a threshold crossing exactly once', () => {
    expect(crossedThreshold(59_000, 61_000, 60_000)).toBe(true);
    expect(crossedThreshold(61_000, 65_000, 60_000)).toBe(false);
    expect(crossedThreshold(10_000, 20_000, 60_000)).toBe(false);
    expect(crossedThreshold(0, 10, 0)).toBe(false);
  });

  it('treats a stale day as no usage today', () => {
    const stale: TimeLimitsState = {
      usage: [
        {
          platform: 'youtube',
          usedTodayMs: 1e7,
          lastActiveAt: 1,
          date: '2026-12-12',
        },
      ],
      lastResetDate: '2026-12-12',
    };
    expect(usageForToday(stale, TODAY)).toEqual([]);
    expect(usageForToday(null, TODAY)).toEqual([]);
  });
});

describe('history', () => {
  const rec = (date: string, ms: number): DailyTimeRecord => ({
    date,
    byPlatform: { youtube: ms },
    totalMs: ms,
  });

  it('archives a finished day idempotently', () => {
    const day: TimeLimitsState = {
      usage: [
        {
          platform: 'youtube',
          usedTodayMs: 1000,
          lastActiveAt: 1,
          date: '2026-12-12',
        },
        {
          platform: 'reddit',
          usedTodayMs: 2000,
          lastActiveAt: 1,
          date: '2026-12-12',
        },
      ],
      lastResetDate: '2026-12-12',
    };
    const once = archiveDay([], day, 90, NOW);
    const twice = archiveDay(once, day, 90, NOW);
    expect(twice).toEqual([
      {
        date: '2026-12-12',
        byPlatform: { youtube: 1000, reddit: 2000 },
        totalMs: 3000,
      },
    ]);
  });

  it('does not add a record for an unused day', () => {
    expect(
      archiveDay([rec('2026-12-01', 5)], empty('2026-12-12'), 90, NOW)
    ).toEqual([rec('2026-12-01', 5)]);
  });

  it('keeps 90 days by default and drops older records, newest first', () => {
    const history = [
      rec('2026-09-13', 1), // exactly 91 days ago -> dropped
      rec('2026-09-14', 2), // 90 days ago -> kept
      rec('2026-12-12', 3),
    ];
    expect(pruneHistory(history, 90, NOW).map((r) => r.date)).toEqual([
      '2026-12-12',
      '2026-09-14',
    ]);
    // Invalid retention falls back to 90 days
    expect(pruneHistory(history, 0, NOW)).toHaveLength(2);
  });

  it('merges today live into the history view and filters by days', () => {
    const today = creditUsage(empty(), 'youtube', 4000, 1e12, TODAY).state;
    const view = historyWithToday(
      [rec('2026-12-12', 1), rec('2026-12-01', 2), rec(TODAY, 999)],
      today,
      90,
      7,
      NOW
    );
    expect(view.map((r) => [r.date, r.totalMs])).toEqual([
      [TODAY, 4000],
      ['2026-12-12', 1],
    ]);
  });
});
