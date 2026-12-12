/**
 * Background usage-time recording: persistence, serialization, daily
 * rollover into the 90-day history, and limit crossings.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  Settings,
  TimeLimitsState,
  TimeTrackingState,
} from '@/shared/types';
import { DEFAULT_SETTINGS, STORAGE_KEYS } from '@/shared/constants';

const store: Record<string, unknown> = {};
const notificationsCreate = vi.fn().mockResolvedValue('id');

vi.mock('webextension-polyfill', () => ({
  default: {
    storage: {
      local: {
        get: vi.fn((key: string) => Promise.resolve({ [key]: store[key] })),
        set: vi.fn((items: Record<string, unknown>) => {
          Object.assign(store, structuredClone(items));
          return Promise.resolve();
        }),
      },
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
      onAlarm: { addListener: vi.fn() },
    },
    notifications: {
      create: (...args: unknown[]): Promise<string> =>
        notificationsCreate(...args) as Promise<string>,
    },
    i18n: { getMessage: vi.fn(() => '') },
    runtime: { getURL: (p: string) => `chrome-extension://id/${p}` },
  },
}));

const timers = await import('@/background/timers');

function setSettings(patch: Partial<Settings>): void {
  store[STORAGE_KEYS.SETTINGS] = {
    ...DEFAULT_SETTINGS,
    stats: { ...DEFAULT_SETTINGS.stats, lastResetDate: '2026-12-13' },
    ...patch,
  };
}

const usageState = (): TimeLimitsState =>
  store[STORAGE_KEYS.TIME_LIMITS_STATE] as TimeLimitsState;

describe('background usage-time recording', () => {
  beforeEach(() => {
    for (const k of Object.keys(store)) {
      delete store[k];
    }
    notificationsCreate.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 13, 12, 0, 0));
    setSettings({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records time with default settings (reports on, limits off)', async () => {
    const usage = await timers.trackTimeActivity('reddit', 5000);
    expect(usage.usedTodayMs).toBe(5000);
    expect(usageState().usage[0]?.platform).toBe('reddit');
    expect(usageState().lastResetDate).toBe('2026-12-13');
  });

  it('records nothing when both reports and limits are off', async () => {
    setSettings({
      timeTracking: { enabled: false, retentionDays: 90 },
      timeLimits: { ...DEFAULT_SETTINGS.timeLimits, enabled: false },
    });
    const usage = await timers.trackTimeActivity('reddit', 5000);
    expect(usage.usedTodayMs).toBe(0);
    expect(store[STORAGE_KEYS.TIME_LIMITS_STATE]).toBeUndefined();
  });

  it('serializes concurrent reports without losing updates', async () => {
    await timers.trackTimeActivity('reddit', 1000);
    vi.advanceTimersByTime(20_000);
    await Promise.all([
      timers.trackTimeActivity('reddit', 5000),
      timers.trackTimeActivity('twitch', 5000),
      timers.trackTimeActivity('reddit', 5000),
    ]);
    const total = usageState().usage.reduce((s, u) => s + u.usedTodayMs, 0);
    // 20s of wall clock: the first report gets 5s, the others are clamped
    // to the (zero) time elapsed since — no double counting.
    expect(total).toBe(1000 + 5000);
  });

  it('survives a restart: state comes from storage only', async () => {
    await timers.trackTimeActivity('reddit', 4000);
    vi.resetModules();
    const fresh = await import('@/background/timers');
    vi.advanceTimersByTime(10_000);
    const usage = await fresh.trackTimeActivity('reddit', 4000);
    expect(usage.usedTodayMs).toBe(8000);
  });

  it('archives yesterday into the history on rollover and keeps 90 days', async () => {
    store[STORAGE_KEYS.TIME_LIMITS_STATE] = {
      usage: [
        {
          platform: 'youtube',
          usedTodayMs: 120_000,
          lastActiveAt: 1,
          date: '2026-12-12',
        },
      ],
      lastResetDate: '2026-12-12',
    } satisfies TimeLimitsState;
    store[STORAGE_KEYS.TIME_TRACKING_STATE] = {
      history: [
        { date: '2026-09-01', byPlatform: { youtube: 1 }, totalMs: 1 },
        { date: '2026-10-01', byPlatform: { youtube: 2 }, totalMs: 2 },
      ],
      lastUpdated: 1,
    } satisfies TimeTrackingState;

    const state = await timers.getTimeLimitsState();
    expect(state).toEqual({ usage: [], lastResetDate: '2026-12-13' });

    const history = (
      store[STORAGE_KEYS.TIME_TRACKING_STATE] as TimeTrackingState
    ).history;
    expect(history.map((r) => r.date)).toEqual(['2026-12-12', '2026-10-01']);
    expect(history[0]?.totalMs).toBe(120_000);

    // Reports include today's live usage
    await timers.trackTimeActivity('reddit', 3000);
    const view = await timers.getTimeTrackingHistory(7);
    expect(view.history.map((r) => [r.date, r.totalMs])).toEqual([
      ['2026-12-13', 3000],
      ['2026-12-12', 120_000],
    ]);
  });

  it('flags the limit crossing once and notifies', async () => {
    setSettings({
      timeLimits: {
        ...DEFAULT_SETTINGS.timeLimits,
        enabled: true,
        warningThresholdPercent: 80,
        limits: [{ platform: 'reddit', dailyLimitMinutes: 1, enabled: true }],
      },
    });
    store[STORAGE_KEYS.TIME_LIMITS_STATE] = {
      usage: [
        {
          platform: 'reddit',
          usedTodayMs: 45_000,
          lastActiveAt: Date.now() - 60_000,
          date: '2026-12-13',
        },
      ],
      lastResetDate: '2026-12-13',
    } satisfies TimeLimitsState;

    // 45s -> 50s crosses the 80% warning (48s)
    let r = await timers.recordTimeActivity('reddit', 5000);
    expect(r.limitReached).toBe(false);
    expect(notificationsCreate).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    r = await timers.recordTimeActivity('reddit', 10_000);
    expect(r.limitReached).toBe(true);
    expect(notificationsCreate).toHaveBeenCalledTimes(2);
    expect((await timers.checkTimeLimit('reddit')).limitReached).toBe(true);
    expect(await timers.getTimeLimitBlockedPlatforms()).toEqual(['reddit']);

    vi.advanceTimersByTime(10_000);
    r = await timers.recordTimeActivity('reddit', 5000);
    expect(r.limitReached).toBe(false); // already past: no new crossing
    expect(notificationsCreate).toHaveBeenCalledTimes(2);
  });
});
