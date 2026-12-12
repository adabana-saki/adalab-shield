/**
 * Daily time-limit enforcement on the open page.
 *
 * When today's usage of the current platform reaches its limit, the regular
 * block overlay (see blockPage.ts) is shown. It is lifted again when the
 * limit no longer applies (limit raised/disabled, blocking turned off,
 * snooze, or a new day). If the user uses the block page's bypass button the
 * overlay stays away for the bypass period (5 minutes), then returns.
 * New navigations are blocked at the network layer by the background (DNR).
 */

import type { Platform, Settings, TimeLimitsState } from '@/shared/types';
import { DEFAULT_BLOCK_PAGE } from '@/shared/constants';
import { getLocalDateString } from '@/shared/utils/date';
import { evaluateTimeLimit, usageForToday } from '@/shared/utils/timeUsage';
import { timeLimitBlockLabel } from '@/shared/utils/timeLimitLabel';
import { createLogger } from '@/shared/utils/logger';
import { showBlockPage } from './blockPage';

const logger = createLogger('timeLimitGuard');

export const TIME_LIMIT_OVERLAY_ID = 'shortshield-timelimit-overlay';

/** How long a bypass from the block page keeps the overlay away. */
export const TIME_LIMIT_BYPASS_MS = 5 * 60_000;

export interface TimeLimitContext {
  readonly settings: Settings | null;
  readonly usageState: TimeLimitsState | null;
  readonly allowlisted: boolean;
}

/** Whether the page should be blocked by the daily limit (pure). */
export function shouldBlockForTimeLimit(
  platform: Platform,
  ctx: TimeLimitContext,
  now: number = Date.now(),
  today: string = getLocalDateString(new Date(now))
): boolean {
  const settings = ctx.settings;
  if (settings === null || !settings.enabled || ctx.allowlisted) {
    return false;
  }
  if (settings.snoozeUntil !== null && settings.snoozeUntil > now) {
    return false;
  }
  const limits = settings.timeLimits;
  if (!limits.enabled || !limits.blockWhenLimitReached) {
    return false;
  }
  return evaluateTimeLimit(
    limits,
    usageForToday(ctx.usageState, today),
    platform
  ).limitReached;
}

export class TimeLimitGuard {
  private shown = false;
  private bypassUntil = 0;
  private bypassTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly platform: Platform,
    private readonly getContext: () => TimeLimitContext,
    private readonly restorePage: () => void
  ) {}

  /** Re-evaluate and show/remove the overlay accordingly. */
  update(): void {
    const now = Date.now();
    const ctx = this.getContext();
    const overlay = document.getElementById(TIME_LIMIT_OVERLAY_ID);

    // Our overlay disappeared without us removing it: the user bypassed.
    if (this.shown && overlay === null) {
      this.shown = false;
      this.bypassUntil = now + TIME_LIMIT_BYPASS_MS;
      this.scheduleBypassEnd();
      logger.info('Time limit bypassed', { platform: this.platform });
    }

    const block = shouldBlockForTimeLimit(this.platform, ctx, now);

    if (block && now >= this.bypassUntil && overlay === null) {
      logger.info('Daily time limit reached, blocking page', {
        platform: this.platform,
      });
      showBlockPage(
        ctx.settings?.blockPage ?? DEFAULT_BLOCK_PAGE,
        timeLimitBlockLabel(this.platform),
        TIME_LIMIT_OVERLAY_ID
      );
      this.shown = true;
    } else if (!block && overlay !== null) {
      this.shown = false;
      overlay.remove();
      this.restorePage();
      logger.info('Time limit block lifted', { platform: this.platform });
    }
  }

  private scheduleBypassEnd(): void {
    if (this.bypassTimer !== null) {
      clearTimeout(this.bypassTimer);
    }
    this.bypassTimer = setTimeout(() => {
      this.bypassTimer = null;
      this.update();
    }, TIME_LIMIT_BYPASS_MS + 250);
  }
}
