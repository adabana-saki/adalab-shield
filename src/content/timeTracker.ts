/**
 * Usage-time tracker for the content script.
 *
 * Measures *active foreground* time on a tracked site and reports it to the
 * background, which owns the stored totals:
 *  - counted only while the tab is visible AND its window has focus
 *    (document.hasFocus()), so background tabs / other windows never count;
 *  - paused when the user is idle: no input for IDLE_THRESHOLD_MS and no
 *    media playing (watching a video without touching the mouse still counts);
 *  - paused while one of our block overlays covers the page.
 * The background additionally clamps reports against the wall clock, so even
 * two "active" tabs can never count more than the real elapsed time.
 */

import browser from 'webextension-polyfill';
import { createMessage } from '@/shared/types';
import type { Platform, TimeTrackActivityMessage } from '@/shared/types';
import { createLogger } from '@/shared/utils/logger';

const logger = createLogger('timeTracker');

/** Sampling period of the activity check. */
export const TICK_MS = 1000;

/** How often accumulated time is sent to the background. */
export const REPORT_INTERVAL_MS = 5000;

/** No input for this long (and no media playing) counts as idle. */
export const IDLE_THRESHOLD_MS = 60_000;

/**
 * Longest gap between two samples that is still credited. Larger gaps mean
 * the timer was throttled or the machine slept, so only this much counts.
 */
export const MAX_TICK_GAP_MS = 2 * TICK_MS;

/** Input events that mark the user as present. */
const ACTIVITY_EVENTS = [
  'mousemove',
  'mousedown',
  'keydown',
  'wheel',
  'scroll',
  'touchstart',
  'pointerdown',
] as const;

/**
 * Accumulates active time from periodic samples. An interval is credited only
 * when the page was active at both of its ends (pure; unit tested).
 */
export class ActiveTimeAccumulator {
  private lastSampleAt: number | null = null;
  private lastActive = false;
  private pendingMs = 0;

  sample(now: number, active: boolean): void {
    if (this.lastSampleAt !== null && active && this.lastActive) {
      const delta = now - this.lastSampleAt;
      if (delta > 0) {
        this.pendingMs += Math.min(delta, MAX_TICK_GAP_MS);
      }
    }
    this.lastSampleAt = now;
    this.lastActive = active;
  }

  /** Accumulated, not yet reported milliseconds. */
  peek(): number {
    return this.pendingMs;
  }

  /** Take (and reset) the accumulated milliseconds. */
  drain(): number {
    const ms = this.pendingMs;
    this.pendingMs = 0;
    return ms;
  }
}

/** Whether the user counts as present (pure; unit tested). */
export function isUserPresent(
  now: number,
  lastInputAt: number,
  mediaPlaying: boolean,
  idleThresholdMs: number = IDLE_THRESHOLD_MS
): boolean {
  return mediaPlaying || now - lastInputAt < idleThresholdMs;
}

/** Whether any audio/video element on the page is currently playing. */
export function isMediaPlaying(root: ParentNode = document): boolean {
  const media = root.querySelectorAll<HTMLMediaElement>('video, audio');
  for (const m of Array.from(media)) {
    if (!m.paused && !m.ended && m.readyState > 2) {
      return true;
    }
  }
  return false;
}

export interface TimeTrackerOptions {
  readonly platform: Platform;
  /** Tracking wanted right now (settings allow it). */
  readonly isEnabled: () => boolean;
  /** One of our block overlays covers the page. */
  readonly isBlocked: () => boolean;
}

/**
 * Start tracking. Returns a function that stops tracking (flushing first).
 */
export function startTimeTracking(options: TimeTrackerOptions): () => void {
  const accumulator = new ActiveTimeAccumulator();
  let lastInputAt = Date.now(); // loading the page counts as activity
  let lastReportAt = Date.now();
  let stopped = false;

  const onInput = (): void => {
    lastInputAt = Date.now();
  };

  const isActiveNow = (now: number): boolean =>
    options.isEnabled() &&
    !options.isBlocked() &&
    document.visibilityState === 'visible' &&
    document.hasFocus() &&
    isUserPresent(now, lastInputAt, isMediaPlaying());

  const report = (): void => {
    lastReportAt = Date.now();
    const durationMs = accumulator.drain();
    if (durationMs <= 0) {
      return;
    }
    const message = createMessage<TimeTrackActivityMessage>({
      type: 'TIME_TRACK_ACTIVITY',
      payload: { platform: options.platform, durationMs },
    });
    browser.runtime.sendMessage(message).catch((error: unknown) => {
      // Extension reloaded/updated: this script is orphaned, stop quietly.
      logger.debug('Failed to report usage time', { error: String(error) });
      if (String(error).includes('Extension context invalidated')) {
        stop();
      }
    });
  };

  const tick = (): void => {
    const now = Date.now();
    const active = isActiveNow(now);
    accumulator.sample(now, active);
    if (
      (!active && accumulator.peek() > 0) ||
      now - lastReportAt >= REPORT_INTERVAL_MS
    ) {
      report();
    }
  };

  // Close the current interval immediately when the page loses the
  // foreground, so time is reported before the tab is throttled or closed.
  const onLeave = (): void => {
    accumulator.sample(Date.now(), false);
    report();
  };
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      onLeave();
    } else {
      onInput();
    }
  };

  for (const event of ACTIVITY_EVENTS) {
    window.addEventListener(event, onInput, { passive: true, capture: true });
  }
  window.addEventListener('focus', onInput);
  window.addEventListener('blur', onLeave);
  window.addEventListener('pagehide', onLeave);
  document.addEventListener('visibilitychange', onVisibility);
  const intervalId = window.setInterval(tick, TICK_MS);
  tick();

  logger.debug('Started time tracking', { platform: options.platform });

  function stop(): void {
    if (stopped) {
      return;
    }
    stopped = true;
    window.clearInterval(intervalId);
    for (const event of ACTIVITY_EVENTS) {
      window.removeEventListener(event, onInput, { capture: true });
    }
    window.removeEventListener('focus', onInput);
    window.removeEventListener('blur', onLeave);
    window.removeEventListener('pagehide', onLeave);
    document.removeEventListener('visibilitychange', onVisibility);
    logger.debug('Stopped time tracking', { platform: options.platform });
  }

  return () => {
    if (!stopped) {
      onLeave();
    }
    stop();
  };
}
