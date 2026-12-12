/**
 * Unit tests for the content-side usage-time tracker and limit guard
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import browser from 'webextension-polyfill';
import {
  ActiveTimeAccumulator,
  IDLE_THRESHOLD_MS,
  MAX_TICK_GAP_MS,
  isMediaPlaying,
  isUserPresent,
  startTimeTracking,
} from '@/content/timeTracker';
import {
  TIME_LIMIT_OVERLAY_ID,
  TimeLimitGuard,
  shouldBlockForTimeLimit,
} from '@/content/timeLimitGuard';
import { DEFAULT_SETTINGS } from '@/shared/constants';
import type { Settings, TimeLimitsState } from '@/shared/types';
import { getLocalDateString } from '@/shared/utils/date';

describe('ActiveTimeAccumulator', () => {
  it('credits intervals that are active at both ends only', () => {
    const acc = new ActiveTimeAccumulator();
    acc.sample(0, true);
    acc.sample(1000, true); // +1000
    acc.sample(2000, false); // ends inactive: not credited
    acc.sample(3000, true); // starts inactive: not credited
    acc.sample(4000, true); // +1000
    expect(acc.peek()).toBe(2000);
  });

  it('caps long gaps (throttled timers, sleep)', () => {
    const acc = new ActiveTimeAccumulator();
    acc.sample(0, true);
    acc.sample(60 * 60_000, true);
    expect(acc.drain()).toBe(MAX_TICK_GAP_MS);
    expect(acc.peek()).toBe(0);
  });
});

describe('isUserPresent', () => {
  it('is present with recent input or playing media', () => {
    expect(isUserPresent(10_000, 0, false)).toBe(true);
    expect(isUserPresent(IDLE_THRESHOLD_MS + 1, 0, false)).toBe(false);
    expect(isUserPresent(IDLE_THRESHOLD_MS * 10, 0, true)).toBe(true);
  });
});

describe('isMediaPlaying', () => {
  it('detects a playing video', () => {
    const root = document.createElement('div');
    const video = document.createElement('video');
    root.appendChild(video);
    expect(isMediaPlaying(root)).toBe(false); // paused by default
    Object.defineProperty(video, 'paused', { value: false });
    Object.defineProperty(video, 'readyState', { value: 4 });
    expect(isMediaPlaying(root)).toBe(true);
  });
});

describe('startTimeTracking', () => {
  let sendMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    sendMessage = vi.fn().mockResolvedValue({ success: true });
    (browser.runtime as unknown as { sendMessage: unknown }).sendMessage =
      sendMessage;
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const reported = (): number =>
    sendMessage.mock.calls.reduce(
      (sum, [m]) =>
        sum + (m as { payload: { durationMs: number } }).payload.durationMs,
      0
    );

  it('reports active foreground time periodically', () => {
    const stop = startTimeTracking({
      platform: 'reddit',
      isEnabled: () => true,
      isBlocked: () => false,
    });
    vi.advanceTimersByTime(10_000);
    expect(sendMessage).toHaveBeenCalled();
    const first = sendMessage.mock.calls[0]![0] as {
      type: string;
      payload: { platform: string };
    };
    expect(first.type).toBe('TIME_TRACK_ACTIVITY');
    expect(first.payload.platform).toBe('reddit');
    stop();
    expect(reported()).toBe(10_000);
  });

  it('does not count while the window is unfocused, blocked or disabled', () => {
    let blocked = false;
    let enabled = true;
    const focus = vi.spyOn(document, 'hasFocus');
    const stop = startTimeTracking({
      platform: 'reddit',
      isEnabled: () => enabled,
      isBlocked: () => blocked,
    });
    focus.mockReturnValue(false);
    vi.advanceTimersByTime(5000);
    focus.mockReturnValue(true);
    blocked = true;
    vi.advanceTimersByTime(5000);
    blocked = false;
    enabled = false;
    vi.advanceTimersByTime(5000);
    stop();
    expect(reported()).toBe(0);
  });

  it('pauses when the user is idle', () => {
    const stop = startTimeTracking({
      platform: 'reddit',
      isEnabled: () => true,
      isBlocked: () => false,
    });
    vi.advanceTimersByTime(IDLE_THRESHOLD_MS + 30_000);
    stop();
    // Only the time before the idle threshold counts.
    expect(reported()).toBeLessThanOrEqual(IDLE_THRESHOLD_MS);
    expect(reported()).toBeGreaterThanOrEqual(IDLE_THRESHOLD_MS - 1000);
  });

  it('flushes immediately when the window loses focus', () => {
    const stop = startTimeTracking({
      platform: 'reddit',
      isEnabled: () => true,
      isBlocked: () => false,
    });
    vi.advanceTimersByTime(3000);
    expect(sendMessage).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('blur'));
    expect(reported()).toBe(3000);
    stop();
  });
});

describe('time limit guard', () => {
  const today = getLocalDateString();
  const settingsWith = (overrides: Partial<Settings> = {}): Settings => ({
    ...DEFAULT_SETTINGS,
    timeLimits: {
      ...DEFAULT_SETTINGS.timeLimits,
      enabled: true,
      blockWhenLimitReached: true,
      limits: [{ platform: 'reddit', dailyLimitMinutes: 1, enabled: true }],
    },
    ...overrides,
  });
  const usageState = (ms: number, date = today): TimeLimitsState => ({
    usage: [{ platform: 'reddit', usedTodayMs: ms, lastActiveAt: 1, date }],
    lastResetDate: date,
  });

  it('blocks only when the limit is used up and blocking applies', () => {
    const ctx = (s: Settings, ms: number, allowlisted = false) => ({
      settings: s,
      usageState: usageState(ms),
      allowlisted,
    });
    expect(shouldBlockForTimeLimit('reddit', ctx(settingsWith(), 60_000))).toBe(
      true
    );
    expect(shouldBlockForTimeLimit('reddit', ctx(settingsWith(), 59_000))).toBe(
      false
    );
    expect(
      shouldBlockForTimeLimit('reddit', ctx(settingsWith(), 60_000, true))
    ).toBe(false);
    expect(
      shouldBlockForTimeLimit(
        'reddit',
        ctx(settingsWith({ enabled: false }), 60_000)
      )
    ).toBe(false);
    expect(
      shouldBlockForTimeLimit(
        'reddit',
        ctx(settingsWith({ snoozeUntil: Date.now() + 60_000 }), 60_000)
      )
    ).toBe(false);
    const noBlock = settingsWith();
    expect(
      shouldBlockForTimeLimit(
        'reddit',
        ctx(
          {
            ...noBlock,
            timeLimits: { ...noBlock.timeLimits, blockWhenLimitReached: false },
          },
          60_000
        )
      )
    ).toBe(false);
    // Yesterday's usage does not count today
    expect(
      shouldBlockForTimeLimit('reddit', {
        settings: settingsWith(),
        usageState: usageState(1e9, '2000-01-01'),
        allowlisted: false,
      })
    ).toBe(false);
  });

  it('shows and lifts the block overlay, respecting a bypass', () => {
    vi.useFakeTimers();
    window.matchMedia = vi.fn(() => ({ matches: false })) as never;
    let ms = 60_000;
    const restore = vi.fn();
    const guard = new TimeLimitGuard(
      'reddit',
      () => ({
        settings: settingsWith(),
        usageState: usageState(ms),
        allowlisted: false,
      }),
      restore
    );

    guard.update();
    expect(document.getElementById(TIME_LIMIT_OVERLAY_ID)).not.toBeNull();

    // User bypasses: overlay removed by the block page itself
    document.getElementById(TIME_LIMIT_OVERLAY_ID)!.remove();
    guard.update();
    expect(document.getElementById(TIME_LIMIT_OVERLAY_ID)).toBeNull();

    // After the bypass period it comes back
    vi.advanceTimersByTime(5 * 60_000 + 500);
    expect(document.getElementById(TIME_LIMIT_OVERLAY_ID)).not.toBeNull();

    // Limit no longer reached (e.g. raised / new day): lifted
    ms = 0;
    guard.update();
    expect(document.getElementById(TIME_LIMIT_OVERLAY_ID)).toBeNull();
    expect(restore).toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('block overlay media handling', () => {
  it('pauses playing media and keeps it paused while the overlay is shown', async () => {
    window.matchMedia = vi.fn(() => ({ matches: false })) as never;
    const { showBlockPage } = await import('@/content/blockPage');
    const video = document.createElement('video');
    const pause = vi.fn();
    Object.defineProperty(video, 'paused', {
      value: false,
      configurable: true,
    });
    Object.defineProperty(video, 'pause', { value: pause });
    document.body.appendChild(video);

    showBlockPage(DEFAULT_SETTINGS.blockPage, 'YouTube', 'media-test-overlay');
    expect(pause).toHaveBeenCalledTimes(1);

    // The player tries to resume while blocked: paused again
    video.dispatchEvent(new Event('play'));
    expect(pause).toHaveBeenCalledTimes(2);

    // Overlay gone (e.g. bypass): playback is allowed, nothing auto-resumes
    document.getElementById('media-test-overlay')!.remove();
    video.dispatchEvent(new Event('play'));
    expect(pause).toHaveBeenCalledTimes(2);
    video.remove();
  });
});
