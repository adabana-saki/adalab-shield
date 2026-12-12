/**
 * Timer management using browser.alarms API
 * Handles focus mode, pomodoro timer, and other time-based features
 */

import browser from 'webextension-polyfill';
import type {
  FocusModeState,
  FocusDuration,
  PomodoroState,
  PomodoroMode,
  TimeLimitsState,
  SiteTimeUsage,
  Platform,
  TimeCheckLimitResult,
  TimeTrackingState,
  ChallengeState,
  ChallengeData,
  ChallengeSubmitResult,
} from '@/shared/types';
import {
  STORAGE_KEYS,
  DEFAULT_FOCUS_STATE,
  DEFAULT_POMODORO_STATE,
  DEFAULT_TIME_LIMITS_STATE,
  DEFAULT_TIME_TRACKING_STATE,
  DEFAULT_CHALLENGE_STATE,
  CHALLENGE_BYPASS_DURATION_SECONDS,
} from '@/shared/constants';
import {
  generateChallenge,
  verifyChallengeAnswer,
  isChallengeValid,
} from '@/shared/utils/challenges';
import { createLogger } from '@/shared/utils/logger';
import {
  archiveDay,
  creditUsage,
  crossedThreshold,
  evaluateTimeLimit,
  findEffectiveLimit,
  getExceededPlatforms,
  historyWithToday,
  isUsageTrackingWanted,
  pruneHistory,
  toTrackedPlatform,
} from '@/shared/utils/timeUsage';
import { platformDisplayName } from '@/shared/utils/timeLimitLabel';
import { getSettings, updateSettings } from './storage';

const logger = createLogger('timers');

/**
 * i18n helper with English fallback (notifications)
 */
function nMsg(key: string, fallback: string, subs?: string[]): string {
  try {
    const m = browser.i18n.getMessage(key, subs);
    return m !== '' ? m : fallback;
  } catch {
    return fallback;
  }
}

/**
 * adalab study sync metadata.
 * `external` marks that the pomodoro state mirrors the adalab timer, so the
 * extension must not auto-advance its own cycle when a phase completes.
 */
export interface AdalabMeta {
  readonly external: boolean;
  readonly taskTitle: string | null;
}

const DEFAULT_ADALAB_META: AdalabMeta = { external: false, taskTitle: null };

export async function getAdalabMeta(): Promise<AdalabMeta> {
  try {
    const result = await browser.storage.local.get(STORAGE_KEYS.ADALAB_META);
    const meta = result[STORAGE_KEYS.ADALAB_META] as AdalabMeta | undefined;
    return meta ?? DEFAULT_ADALAB_META;
  } catch {
    return DEFAULT_ADALAB_META;
  }
}

async function saveAdalabMeta(meta: AdalabMeta): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.ADALAB_META]: meta });
}

/**
 * Alarm names
 */
export const ALARM_NAMES = {
  FOCUS_END: 'shortshield_focus_end',
  POMODORO_TICK: 'shortshield_pomodoro_tick',
  POMODORO_END: 'shortshield_pomodoro_end',
  TIME_LIMITS_RESET: 'shortshield_time_limits_reset',
} as const;

/**
 * Get current focus mode state from storage
 */
export async function getFocusState(): Promise<FocusModeState> {
  try {
    const result = await browser.storage.local.get(STORAGE_KEYS.FOCUS_STATE);
    const state = result[STORAGE_KEYS.FOCUS_STATE] as
      | FocusModeState
      | undefined;

    if (!state) {
      return DEFAULT_FOCUS_STATE;
    }

    // Check if focus has expired
    if (
      state.isActive &&
      state.endTime !== null &&
      Date.now() >= state.endTime
    ) {
      logger.info('Focus session expired, resetting state');
      await saveFocusState(DEFAULT_FOCUS_STATE);
      return DEFAULT_FOCUS_STATE;
    }

    return state;
  } catch (error) {
    logger.error('Failed to get focus state', { error });
    return DEFAULT_FOCUS_STATE;
  }
}

/**
 * Save focus mode state to storage
 */
export async function saveFocusState(state: FocusModeState): Promise<void> {
  try {
    await browser.storage.local.set({
      [STORAGE_KEYS.FOCUS_STATE]: state,
    });
    logger.debug('Focus state saved', { isActive: state.isActive });
  } catch (error) {
    logger.error('Failed to save focus state', { error });
    throw error;
  }
}

/**
 * Start a focus mode session
 */
export async function startFocusMode(
  duration: FocusDuration
): Promise<FocusModeState> {
  const settings = await getSettings();

  if (!settings.focusMode.enabled) {
    throw new Error('Focus mode is disabled');
  }

  const currentState = await getFocusState();
  if (currentState.isActive) {
    throw new Error('Focus mode is already active');
  }

  const now = Date.now();
  const endTime = now + duration * 60 * 1000; // Convert minutes to milliseconds

  const newState: FocusModeState = {
    isActive: true,
    endTime,
    duration,
    startedAt: now,
  };

  // Create alarm for focus end
  await browser.alarms.create(ALARM_NAMES.FOCUS_END, {
    when: endTime,
  });

  await saveFocusState(newState);

  // Show notification if enabled
  if (settings.focusMode.enableNotifications) {
    await showFocusNotification('focusStarted', duration);
  }

  logger.info('Focus mode started', { duration, endTime });
  return newState;
}

/**
 * Cancel focus mode session
 */
export async function cancelFocusMode(): Promise<FocusModeState> {
  const settings = await getSettings();
  const currentState = await getFocusState();

  if (!currentState.isActive) {
    return currentState;
  }

  // Check if cancellation is allowed
  if (!settings.focusMode.softLock) {
    throw new Error('Focus mode cannot be cancelled (soft lock disabled)');
  }

  // Clear the alarm
  await browser.alarms.clear(ALARM_NAMES.FOCUS_END);

  await saveFocusState(DEFAULT_FOCUS_STATE);

  if (settings.focusMode.enableNotifications) {
    await showFocusNotification('focusCancelled');
  }

  logger.info('Focus mode cancelled');
  return DEFAULT_FOCUS_STATE;
}

/**
 * Extend focus mode by additional minutes
 */
export async function extendFocusMode(
  additionalMinutes: number
): Promise<FocusModeState> {
  const currentState = await getFocusState();

  if (!currentState.isActive || currentState.endTime === null) {
    throw new Error('No active focus session to extend');
  }

  const newEndTime = currentState.endTime + additionalMinutes * 60 * 1000;

  const newState: FocusModeState = {
    ...currentState,
    endTime: newEndTime,
  };

  // Update alarm
  await browser.alarms.clear(ALARM_NAMES.FOCUS_END);
  await browser.alarms.create(ALARM_NAMES.FOCUS_END, {
    when: newEndTime,
  });

  await saveFocusState(newState);

  logger.info('Focus mode extended', { additionalMinutes, newEndTime });
  return newState;
}

/**
 * Handle alarm events
 */
export async function handleAlarm(alarm: browser.Alarms.Alarm): Promise<void> {
  logger.debug('Alarm triggered', { name: alarm.name });

  switch (alarm.name) {
    case ALARM_NAMES.FOCUS_END:
      await handleFocusEnd();
      break;
    case ALARM_NAMES.POMODORO_END:
      await handlePomodoroEnd();
      break;
    case ALARM_NAMES.TIME_LIMITS_RESET:
      await handleTimeLimitsReset();
      break;
    default:
      // Other listeners may own this alarm (e.g. the periodic refresh)
      logger.debug('Alarm not handled here', { name: alarm.name });
  }
}

/**
 * Handle focus mode end
 */
async function handleFocusEnd(): Promise<void> {
  const settings = await getSettings();

  await saveFocusState(DEFAULT_FOCUS_STATE);

  if (settings.focusMode.enableNotifications) {
    await showFocusNotification('focusCompleted');
  }

  logger.info('Focus mode ended');
}

/**
 * Show focus mode notification
 */
async function showFocusNotification(
  type: 'focusStarted' | 'focusCompleted' | 'focusCancelled',
  duration?: number
): Promise<void> {
  try {
    const titles: Record<typeof type, string> = {
      focusStarted: nMsg('notifFocusStartedTitle', 'Focus Mode Started'),
      focusCompleted: nMsg(
        'notifFocusCompletedTitle',
        'Focus Session Complete!'
      ),
      focusCancelled: nMsg('notifFocusCancelledTitle', 'Focus Mode Cancelled'),
    };

    const messages: Record<typeof type, string> = {
      focusStarted: nMsg(
        'notifFocusStartedMessage',
        `Stay focused for ${duration ?? 0} minutes. You can do it!`,
        [String(duration ?? 0)]
      ),
      focusCompleted: nMsg(
        'notifFocusCompletedMessage',
        'Great job! You completed your focus session.'
      ),
      focusCancelled: nMsg(
        'notifFocusCancelledMessage',
        'Focus mode has been cancelled.'
      ),
    };

    await browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon-128.png'),
      title: titles[type],
      message: messages[type],
    });
  } catch (error) {
    // Notifications might not be available in all contexts
    logger.debug('Could not show notification', { error });
  }
}

// =============================================================================
// POMODORO TIMER
// =============================================================================

/**
 * Get current pomodoro state from storage
 */
export async function getPomodoroState(): Promise<PomodoroState> {
  try {
    const result = await browser.storage.local.get(STORAGE_KEYS.POMODORO_STATE);
    const state = result[STORAGE_KEYS.POMODORO_STATE] as
      | PomodoroState
      | undefined;

    if (!state) {
      return DEFAULT_POMODORO_STATE;
    }

    // Check if timer has expired
    if (
      state.isRunning &&
      state.endTime !== null &&
      Date.now() >= state.endTime
    ) {
      logger.info('Pomodoro session expired, handling completion');
      return await handlePomodoroComplete(state);
    }

    // Update timeRemainingMs for active timers
    if (state.isRunning && state.endTime !== null) {
      const remaining = Math.max(0, state.endTime - Date.now());
      return { ...state, timeRemainingMs: remaining };
    }

    return state;
  } catch (error) {
    logger.error('Failed to get pomodoro state', { error });
    return DEFAULT_POMODORO_STATE;
  }
}

/**
 * Save pomodoro state to storage
 */
export async function savePomodoroState(state: PomodoroState): Promise<void> {
  try {
    await browser.storage.local.set({
      [STORAGE_KEYS.POMODORO_STATE]: state,
    });
    logger.debug('Pomodoro state saved', {
      mode: state.mode,
      isRunning: state.isRunning,
    });
  } catch (error) {
    logger.error('Failed to save pomodoro state', { error });
    throw error;
  }
}

/**
 * Get duration for a pomodoro mode
 */
async function getPomodoroDuration(mode: PomodoroMode): Promise<number> {
  const settings = await getSettings();
  switch (mode) {
    case 'work':
      return settings.pomodoro.workDurationMinutes * 60 * 1000;
    case 'break':
      return settings.pomodoro.breakDurationMinutes * 60 * 1000;
    case 'longBreak':
      return settings.pomodoro.longBreakDurationMinutes * 60 * 1000;
    default:
      return 0;
  }
}

/**
 * Start a pomodoro session
 */
export async function startPomodoro(
  mode: 'work' | 'break' | 'longBreak'
): Promise<PomodoroState> {
  const settings = await getSettings();

  if (!settings.pomodoro.enabled) {
    throw new Error('Pomodoro timer is disabled');
  }

  const currentState = await getPomodoroState();

  // Don't allow starting if already running
  if (currentState.isRunning) {
    throw new Error('Pomodoro timer is already running');
  }

  const durationMs = await getPomodoroDuration(mode);
  const now = Date.now();
  const endTime = now + durationMs;

  const newState: PomodoroState = {
    isRunning: true,
    mode,
    timeRemainingMs: durationMs,
    sessionCount: currentState.sessionCount,
    startedAt: now,
    endTime,
  };

  // Create alarm for pomodoro end
  await browser.alarms.create(ALARM_NAMES.POMODORO_END, {
    when: endTime,
  });

  await savePomodoroState(newState);

  if (settings.pomodoro.soundEnabled) {
    await showPomodoroNotification('started', mode);
  }

  logger.info('Pomodoro started', { mode, durationMs });
  return newState;
}

/**
 * Pause the pomodoro timer
 */
export async function pausePomodoro(): Promise<PomodoroState> {
  const currentState = await getPomodoroState();

  if (!currentState.isRunning) {
    throw new Error('Pomodoro timer is not running');
  }

  // Calculate remaining time
  const timeRemainingMs = currentState.endTime
    ? Math.max(0, currentState.endTime - Date.now())
    : currentState.timeRemainingMs;

  const newState: PomodoroState = {
    ...currentState,
    isRunning: false,
    timeRemainingMs,
    endTime: null,
  };

  // Clear the alarm
  await browser.alarms.clear(ALARM_NAMES.POMODORO_END);

  await savePomodoroState(newState);

  logger.info('Pomodoro paused', { timeRemainingMs });
  return newState;
}

/**
 * Resume the pomodoro timer
 */
export async function resumePomodoro(): Promise<PomodoroState> {
  const currentState = await getPomodoroState();

  if (currentState.isRunning) {
    throw new Error('Pomodoro timer is already running');
  }

  if (currentState.mode === 'idle') {
    throw new Error('No pomodoro session to resume');
  }

  const now = Date.now();
  const endTime = now + currentState.timeRemainingMs;

  const newState: PomodoroState = {
    ...currentState,
    isRunning: true,
    endTime,
  };

  // Create alarm for pomodoro end
  await browser.alarms.create(ALARM_NAMES.POMODORO_END, {
    when: endTime,
  });

  await savePomodoroState(newState);

  logger.info('Pomodoro resumed', {
    timeRemainingMs: currentState.timeRemainingMs,
  });
  return newState;
}

/**
 * Stop the pomodoro timer and reset
 */
export async function stopPomodoro(): Promise<PomodoroState> {
  // Clear any alarms
  await browser.alarms.clear(ALARM_NAMES.POMODORO_END);

  await savePomodoroState(DEFAULT_POMODORO_STATE);

  logger.info('Pomodoro stopped');
  return DEFAULT_POMODORO_STATE;
}

/**
 * Skip to the next pomodoro session
 */
export async function skipPomodoro(): Promise<PomodoroState> {
  const settings = await getSettings();
  const currentState = await getPomodoroState();

  // Clear any existing alarm
  await browser.alarms.clear(ALARM_NAMES.POMODORO_END);

  let nextMode: PomodoroMode;
  let newSessionCount = currentState.sessionCount;

  switch (currentState.mode) {
    case 'work':
      // Increment session count
      newSessionCount++;
      // Check if it's time for a long break
      if (newSessionCount >= settings.pomodoro.sessionsBeforeLongBreak) {
        nextMode = 'longBreak';
      } else {
        nextMode = 'break';
      }
      break;
    case 'break':
      nextMode = 'work';
      break;
    case 'longBreak':
      // Reset session count after long break
      newSessionCount = 0;
      nextMode = 'work';
      break;
    default:
      // If idle, start work
      nextMode = 'work';
      break;
  }

  // Update session count first
  const intermediateState: PomodoroState = {
    ...DEFAULT_POMODORO_STATE,
    sessionCount: newSessionCount,
  };
  await savePomodoroState(intermediateState);

  // Auto-start if enabled
  const shouldAutoStart =
    nextMode === 'break' || nextMode === 'longBreak'
      ? settings.pomodoro.autoStartBreaks
      : settings.pomodoro.autoStartWork;

  if (shouldAutoStart) {
    return await startPomodoro(nextMode);
  }

  // Otherwise, set to idle with the new mode ready
  const idleState: PomodoroState = {
    isRunning: false,
    mode: nextMode,
    timeRemainingMs: await getPomodoroDuration(nextMode),
    sessionCount: newSessionCount,
    startedAt: null,
    endTime: null,
  };

  await savePomodoroState(idleState);

  logger.info('Pomodoro skipped', { nextMode, sessionCount: newSessionCount });
  return idleState;
}

/**
 * Mirror an external pomodoro timer (adalab study web app).
 * The external app is the source of truth: work keeps blocking active,
 * break/longBreak unblock content, idle resets to the default state.
 */
export async function syncExternalPomodoro(payload: {
  readonly phase: 'work' | 'short_break' | 'long_break' | 'idle';
  readonly running: boolean;
  readonly endTime: number | null;
  readonly taskTitle?: string | null;
}): Promise<PomodoroState> {
  const settings = await getSettings();
  if (!settings.adalabSync.enabled) {
    throw new Error('adalab sync is disabled');
  }

  const currentState = await getPomodoroState();

  if (!payload.running || payload.phase === 'idle') {
    await browser.alarms.clear(ALARM_NAMES.POMODORO_END);
    await saveAdalabMeta(DEFAULT_ADALAB_META);
    const idleState: PomodoroState = {
      ...DEFAULT_POMODORO_STATE,
      sessionCount: currentState.sessionCount,
    };
    await savePomodoroState(idleState);
    logger.info('External pomodoro sync: idle');
    return idleState;
  }

  const mode: PomodoroMode =
    payload.phase === 'work'
      ? 'work'
      : payload.phase === 'short_break'
        ? 'break'
        : 'longBreak';

  const now = Date.now();
  const endTime = payload.endTime ?? now;
  const timeRemainingMs = Math.max(0, endTime - now);

  const newState: PomodoroState = {
    isRunning: true,
    mode,
    timeRemainingMs,
    sessionCount: currentState.sessionCount,
    startedAt: now,
    endTime,
  };

  // Keep the end alarm so the phase resolves even if the adalab tab closes
  await browser.alarms.create(ALARM_NAMES.POMODORO_END, { when: endTime });
  await saveAdalabMeta({
    external: true,
    taskTitle: payload.taskTitle ?? null,
  });
  await savePomodoroState(newState);

  logger.info('External pomodoro sync', { mode, timeRemainingMs });
  return newState;
}

/**
 * Handle pomodoro timer completion
 */
async function handlePomodoroComplete(
  state: PomodoroState
): Promise<PomodoroState> {
  const settings = await getSettings();

  // External (adalab) timer: the web app owns the cycle. Do not auto-advance,
  // just settle into idle and wait for the next sync.
  const adalabMeta = await getAdalabMeta();
  if (adalabMeta.external) {
    await saveAdalabMeta(DEFAULT_ADALAB_META);
    const idleState: PomodoroState = {
      ...DEFAULT_POMODORO_STATE,
      sessionCount: state.sessionCount,
    };
    await savePomodoroState(idleState);
    logger.info('External pomodoro phase completed, settling to idle');
    return idleState;
  }

  let nextMode: PomodoroMode;
  let newSessionCount = state.sessionCount;

  switch (state.mode) {
    case 'work':
      newSessionCount++;
      if (newSessionCount >= settings.pomodoro.sessionsBeforeLongBreak) {
        nextMode = 'longBreak';
      } else {
        nextMode = 'break';
      }
      break;
    case 'break':
      nextMode = 'work';
      break;
    case 'longBreak':
      newSessionCount = 0;
      nextMode = 'work';
      break;
    default:
      nextMode = 'idle';
      break;
  }

  // Show notification
  if (settings.pomodoro.soundEnabled) {
    await showPomodoroNotification('completed', state.mode);
  }

  // Auto-start next session if enabled
  const shouldAutoStart =
    nextMode === 'break' || nextMode === 'longBreak'
      ? settings.pomodoro.autoStartBreaks
      : settings.pomodoro.autoStartWork;

  if (shouldAutoStart && nextMode !== 'idle') {
    // Update session count before starting
    const tempState: PomodoroState = {
      ...DEFAULT_POMODORO_STATE,
      sessionCount: newSessionCount,
    };
    await savePomodoroState(tempState);
    return await startPomodoro(nextMode);
  }

  // Set next mode as ready but not running
  const nextDuration = await getPomodoroDuration(nextMode);
  const newState: PomodoroState = {
    isRunning: false,
    mode: nextMode,
    timeRemainingMs: nextDuration,
    sessionCount: newSessionCount,
    startedAt: null,
    endTime: null,
  };

  await savePomodoroState(newState);
  return newState;
}

/**
 * Handle pomodoro alarm
 */
async function handlePomodoroEnd(): Promise<void> {
  const state = await getPomodoroState();

  if (state.isRunning && state.mode !== 'idle') {
    await handlePomodoroComplete(state);
    logger.info('Pomodoro timer completed via alarm');
  }
}

/**
 * Show pomodoro notification
 */
async function showPomodoroNotification(
  type: 'started' | 'completed',
  mode: PomodoroMode
): Promise<void> {
  try {
    const modeNames: Record<PomodoroMode, string> = {
      work: nMsg('pomodoroModeWork', 'Work'),
      break: nMsg('pomodoroModeBreak', 'Break'),
      longBreak: nMsg('pomodoroModeLongBreak', 'Long Break'),
      idle: 'Idle',
    };

    const modeName = modeNames[mode];

    const titles: Record<typeof type, string> = {
      started: nMsg('notifPomodoroStartedTitle', `${modeName} Started`, [
        modeName,
      ]),
      completed: nMsg('notifPomodoroCompletedTitle', `${modeName} Complete!`, [
        modeName,
      ]),
    };

    const messages: Record<typeof type, string> = {
      started:
        mode === 'work'
          ? nMsg('notifPomodoroWorkStartedMessage', 'Time to focus!')
          : nMsg(
              'notifPomodoroBreakStartedMessage',
              'Take a break, you earned it!'
            ),
      completed:
        mode === 'work'
          ? nMsg(
              'notifPomodoroWorkCompletedMessage',
              'Great work! Time for a break.'
            )
          : nMsg(
              'notifPomodoroBreakCompletedMessage',
              'Break over! Ready to focus?'
            ),
    };

    await browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon-128.png'),
      title: titles[type],
      message: messages[type],
    });
  } catch (error) {
    logger.debug('Could not show pomodoro notification', { error });
  }
}

/**
 * Initialize timer listeners
 */
export function initializeTimers(): void {
  browser.alarms.onAlarm.addListener((alarm) => {
    void handleAlarm(alarm);
  });
  logger.info('Timer listeners initialized');

  // Check for any stale focus state on startup
  void getFocusState().then((state) => {
    if (state.isActive) {
      logger.info('Active focus session detected on startup', {
        endTime: state.endTime,
        remaining: state.endTime
          ? Math.round((state.endTime - Date.now()) / 1000 / 60)
          : 0,
      });
    }
  });

  // Check for any active pomodoro timer on startup
  void getPomodoroState().then((state) => {
    if (state.isRunning) {
      logger.info('Active pomodoro session detected on startup', {
        mode: state.mode,
        remaining: state.timeRemainingMs
          ? Math.round(state.timeRemainingMs / 1000 / 60)
          : 0,
      });
    }
  });

  // Set up daily reset alarm for time limits
  void setupTimeLimitsResetAlarm();
  // Check if time limits need reset on startup
  void checkTimeLimitsReset();
}

// =============================================================================
// TIME LIMITS
// =============================================================================
//
// Usage time is reported by the content script of a tracked site (only while
// the tab is visible, the window focused and the user active) and credited
// here. All mutations go through `serializeTimeWrites` so concurrent reports
// from several tabs never lose updates, and every value lives in
// storage.local so a service-worker restart loses nothing. Reports are
// clamped against the wall clock (see clampCredit), so several tabs can never
// count more time than actually elapsed.

/**
 * Get today's date string in YYYY-MM-DD format
 */
function getTodayDateString(): string {
  return getLocalDateString();
}

/** Serialize read-modify-write cycles on the time-usage state. */
let timeWriteQueue: Promise<unknown> = Promise.resolve();
function serializeTimeWrites<T>(task: () => Promise<T>): Promise<T> {
  const run = timeWriteQueue.then(task, task);
  timeWriteQueue = run.catch(() => undefined);
  return run;
}

/** Read the raw stored usage state (no rollover). */
async function readTimeLimitsState(): Promise<TimeLimitsState | undefined> {
  const result = await browser.storage.local.get(
    STORAGE_KEYS.TIME_LIMITS_STATE
  );
  return result[STORAGE_KEYS.TIME_LIMITS_STATE] as TimeLimitsState | undefined;
}

/**
 * Archive a previous day's usage into the history (if time tracking is on)
 * and start a fresh day. Must run inside serializeTimeWrites.
 */
async function rolloverIfNeeded(): Promise<TimeLimitsState> {
  const today = getTodayDateString();
  const stored = await readTimeLimitsState();
  if (stored?.lastResetDate === today) {
    return stored;
  }

  if (stored !== undefined) {
    logger.info('New day detected, archiving and resetting time usage', {
      previousDate: stored.lastResetDate,
    });
    await saveToTimeTrackingHistory(stored);
  }

  const fresh: TimeLimitsState = { usage: [], lastResetDate: today };
  await saveTimeLimitsState(fresh);
  return fresh;
}

/**
 * Get current time limits state from storage (rolled over to today)
 */
export async function getTimeLimitsState(): Promise<TimeLimitsState> {
  try {
    const stored = await readTimeLimitsState();
    if (stored?.lastResetDate === getTodayDateString()) {
      return stored;
    }
    return await serializeTimeWrites(rolloverIfNeeded);
  } catch (error) {
    logger.error('Failed to get time limits state', { error });
    return {
      ...DEFAULT_TIME_LIMITS_STATE,
      lastResetDate: getTodayDateString(),
    };
  }
}

/**
 * Save time limits state to storage
 */
export async function saveTimeLimitsState(
  state: TimeLimitsState
): Promise<void> {
  try {
    await browser.storage.local.set({
      [STORAGE_KEYS.TIME_LIMITS_STATE]: state,
    });
    logger.debug('Time limits state saved', { usageCount: state.usage.length });
  } catch (error) {
    logger.error('Failed to save time limits state', { error });
    throw error;
  }
}

/** Result of recording activity, including limit transitions. */
export interface TimeActivityResult {
  readonly usage: SiteTimeUsage;
  /** The daily limit was crossed by this report (block now). */
  readonly limitReached: boolean;
}

async function notifyTimeLimit(
  kind: 'warning' | 'reached',
  platform: Platform,
  percent: number
): Promise<void> {
  try {
    const name = platformDisplayName(platform);
    const title =
      kind === 'reached'
        ? nMsg('notifTimeLimitReachedTitle', 'Daily limit reached')
        : nMsg('notifTimeLimitWarningTitle', 'Approaching daily limit');
    const message =
      kind === 'reached'
        ? nMsg(
            'notifTimeLimitReachedMessage',
            `You've used today's time on ${name}.`,
            [name]
          )
        : nMsg(
            'notifTimeLimitWarningMessage',
            `${percent}% of today's time on ${name} is used.`,
            [name, String(percent)]
          );
    await browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon-128.png'),
      title,
      message,
    });
  } catch (error) {
    logger.debug('Could not show time limit notification', { error });
  }
}

/**
 * Record active foreground time for a platform.
 */
export async function recordTimeActivity(
  platform: Platform,
  durationMs: number
): Promise<TimeActivityResult> {
  const settings = await getSettings();
  const today = getTodayDateString();

  if (!isUsageTrackingWanted(settings)) {
    return {
      usage: {
        platform: toTrackedPlatform(platform),
        usedTodayMs: 0,
        lastActiveAt: null,
        date: today,
      },
      limitReached: false,
    };
  }

  const credit = await serializeTimeWrites(async () => {
    const state = await rolloverIfNeeded();
    const result = creditUsage(
      state,
      platform,
      durationMs,
      Date.now(),
      state.lastResetDate
    );
    if (result.creditedMs > 0) {
      await saveTimeLimitsState(result.state);
    }
    return result;
  });

  // Limit transitions (each crossing happens at most once per day)
  let limitReached = false;
  const limit = settings.timeLimits.enabled
    ? findEffectiveLimit(settings.timeLimits, platform)
    : undefined;
  if (limit !== undefined && credit.creditedMs > 0) {
    const limitMs = limit.dailyLimitMinutes * 60_000;
    const warnPercent = settings.timeLimits.warningThresholdPercent;
    const warnMs = (limitMs * warnPercent) / 100;
    if (
      crossedThreshold(credit.previousMs, credit.usage.usedTodayMs, limitMs)
    ) {
      limitReached = true;
      logger.info('Daily time limit reached', { platform });
      void notifyTimeLimit('reached', credit.usage.platform, 100);
    } else if (
      warnPercent > 0 &&
      warnPercent < 100 &&
      crossedThreshold(credit.previousMs, credit.usage.usedTodayMs, warnMs)
    ) {
      void notifyTimeLimit('warning', credit.usage.platform, warnPercent);
    }
  }

  logger.debug('Time activity tracked', {
    platform,
    reportedMs: durationMs,
    creditedMs: credit.creditedMs,
    totalMs: credit.usage.usedTodayMs,
  });

  return { usage: credit.usage, limitReached };
}

/**
 * Track time activity for a platform (returns the updated usage)
 */
export async function trackTimeActivity(
  platform: Platform,
  durationMs: number
): Promise<SiteTimeUsage> {
  return (await recordTimeActivity(platform, durationMs)).usage;
}

/**
 * Check if time limit is reached for a platform
 */
export async function checkTimeLimit(
  platform: Platform
): Promise<TimeCheckLimitResult> {
  const settings = await getSettings();
  const state = await getTimeLimitsState();
  return evaluateTimeLimit(settings.timeLimits, state.usage, platform);
}

/**
 * Platforms whose daily limit is used up and should be blocked now.
 */
export async function getTimeLimitBlockedPlatforms(): Promise<Platform[]> {
  const settings = await getSettings();
  if (
    !settings.timeLimits.enabled ||
    !settings.timeLimits.blockWhenLimitReached
  ) {
    return [];
  }
  const state = await getTimeLimitsState();
  return getExceededPlatforms(settings.timeLimits, state.usage);
}

/**
 * Reset time usage for a platform or all platforms
 */
export async function resetTimeUsage(
  platform?: Platform
): Promise<TimeLimitsState> {
  return serializeTimeWrites(async () => {
    const state = await rolloverIfNeeded();
    const tracked = platform !== undefined ? toTrackedPlatform(platform) : null;
    const newState: TimeLimitsState = {
      usage:
        tracked !== null
          ? state.usage.filter((u) => u.platform !== tracked)
          : [],
      lastResetDate: state.lastResetDate,
    };
    await saveTimeLimitsState(newState);
    logger.info('Time usage reset', { platform: tracked ?? 'all' });
    return newState;
  });
}

/**
 * Handle time limits reset alarm (daily reset at local midnight)
 */
async function handleTimeLimitsReset(): Promise<void> {
  logger.info('Daily time limits rollover triggered');
  await serializeTimeWrites(rolloverIfNeeded);

  // Reschedule for next day
  await setupTimeLimitsResetAlarm();
}

/**
 * Set up alarm for daily time limits reset at midnight
 */
async function setupTimeLimitsResetAlarm(): Promise<void> {
  // Calculate time until midnight
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);

  // Absolute time, so a service-worker restart does not push it back.
  await browser.alarms.create(ALARM_NAMES.TIME_LIMITS_RESET, {
    when: tomorrow.getTime() + 1000,
  });

  logger.debug('Time limits reset alarm scheduled', {
    minutesUntilMidnight: Math.round(
      (tomorrow.getTime() - now.getTime()) / 1000 / 60
    ),
  });
}

/**
 * Roll over (archive + reset) if the stored day is stale, e.g. on browser
 * startup after midnight.
 */
async function checkTimeLimitsReset(): Promise<void> {
  try {
    await serializeTimeWrites(rolloverIfNeeded);
  } catch (error) {
    logger.error('Failed to roll over time usage', { error });
  }
}

// =============================================================================
// TIME TRACKING HISTORY
// =============================================================================

/**
 * Get time tracking history state from storage
 */
export async function getTimeTrackingState(): Promise<TimeTrackingState> {
  try {
    const result = await browser.storage.local.get(
      STORAGE_KEYS.TIME_TRACKING_STATE
    );
    const state = result[STORAGE_KEYS.TIME_TRACKING_STATE] as
      | TimeTrackingState
      | undefined;

    if (!state) {
      return DEFAULT_TIME_TRACKING_STATE;
    }

    return state;
  } catch (error) {
    logger.error('Failed to get time tracking state', { error });
    return DEFAULT_TIME_TRACKING_STATE;
  }
}

/**
 * Save time tracking history state to storage
 */
export async function saveTimeTrackingState(
  state: TimeTrackingState
): Promise<void> {
  try {
    await browser.storage.local.set({
      [STORAGE_KEYS.TIME_TRACKING_STATE]: state,
    });
    logger.debug('Time tracking state saved', {
      historyLength: state.history.length,
    });
  } catch (error) {
    logger.error('Failed to save time tracking state', { error });
    throw error;
  }
}

/**
 * Archive a finished day into the history (only when time tracking/reports
 * are on) and drop records older than the retention period.
 */
async function saveToTimeTrackingHistory(
  finished: TimeLimitsState
): Promise<void> {
  const settings = await getSettings();
  const state = await getTimeTrackingState();

  const newHistory = settings.timeTracking.enabled
    ? archiveDay(state.history, finished, settings.timeTracking.retentionDays)
    : pruneHistory(state.history, settings.timeTracking.retentionDays);

  if (
    newHistory.length === state.history.length &&
    newHistory.every((r, i) => r === state.history[i])
  ) {
    return; // nothing changed
  }

  await saveTimeTrackingState({
    history: newHistory,
    lastUpdated: Date.now(),
  });
  logger.info('Time tracking history updated', {
    date: finished.lastResetDate,
    records: newHistory.length,
  });
}

/**
 * Get time tracking history, optionally limited to a number of days
 * (includes today's live totals)
 */
export async function getTimeTrackingHistory(
  days?: number
): Promise<TimeTrackingState> {
  const settings = await getSettings();
  const timeLimitsState = await getTimeLimitsState();
  const state = await getTimeTrackingState();

  return {
    history: historyWithToday(
      state.history,
      timeLimitsState,
      settings.timeTracking.retentionDays,
      days
    ),
    lastUpdated: state.lastUpdated,
  };
}

/**
 * Clear time tracking history
 */
export async function clearTimeTrackingHistory(): Promise<TimeTrackingState> {
  const newState: TimeTrackingState = {
    history: [],
    lastUpdated: Date.now(),
  };

  await saveTimeTrackingState(newState);
  logger.info('Time tracking history cleared');

  return newState;
}

// ============================================================================
// Challenge Mode Functions
// ============================================================================

/**
 * Get current challenge state from storage
 */
export async function getChallengeState(): Promise<ChallengeState> {
  try {
    const result = await browser.storage.local.get(
      STORAGE_KEYS.CHALLENGE_STATE
    );
    const state = result[STORAGE_KEYS.CHALLENGE_STATE] as
      | ChallengeState
      | undefined;

    if (!state) {
      return DEFAULT_CHALLENGE_STATE;
    }

    // Check if current challenge has expired
    if (state.currentChallenge && !isChallengeValid(state.currentChallenge)) {
      const newState: ChallengeState = {
        ...state,
        currentChallenge: null,
      };
      await saveChallengeState(newState);
      return newState;
    }

    return state;
  } catch (error) {
    logger.error('Failed to get challenge state', { error });
    return DEFAULT_CHALLENGE_STATE;
  }
}

/**
 * Save challenge state to storage
 */
export async function saveChallengeState(state: ChallengeState): Promise<void> {
  try {
    await browser.storage.local.set({
      [STORAGE_KEYS.CHALLENGE_STATE]: state,
    });
    logger.debug('Challenge state saved');
  } catch (error) {
    logger.error('Failed to save challenge state', { error });
    throw error;
  }
}

/**
 * Request a new challenge for bypass
 */
export async function requestChallenge(): Promise<ChallengeData> {
  const settings = await getSettings();

  if (!settings.challenge.enabled) {
    throw new Error('Challenge mode is disabled');
  }

  if (settings.challenge.disableBypassEntirely) {
    throw new Error('Bypass is disabled');
  }

  const state = await getChallengeState();

  // Check cooldown
  if (state.lastBypassAt !== null) {
    const cooldownEnd =
      state.lastBypassAt + settings.challenge.cooldownSeconds * 1000;
    if (Date.now() < cooldownEnd) {
      const remainingSeconds = Math.ceil((cooldownEnd - Date.now()) / 1000);
      throw new Error(
        `Cooldown active. Please wait ${remainingSeconds} seconds.`
      );
    }
  }

  // Generate new challenge
  const challenge = generateChallenge(
    settings.challenge.challengeType,
    settings.challenge.difficulty
  );

  // Save state with new challenge
  const newState: ChallengeState = {
    ...state,
    currentChallenge: challenge,
  };
  await saveChallengeState(newState);

  logger.info('Challenge generated', {
    type: challenge.type,
    difficulty: challenge.difficulty,
  });

  return challenge;
}

/**
 * Submit a challenge answer
 */
export async function submitChallengeAnswer(
  userAnswer: string
): Promise<ChallengeSubmitResult> {
  const settings = await getSettings();

  if (!settings.challenge.enabled) {
    throw new Error('Challenge mode is disabled');
  }

  const state = await getChallengeState();

  if (!state.currentChallenge) {
    throw new Error('No active challenge');
  }

  // Verify answer
  const correct = verifyChallengeAnswer(state.currentChallenge, userAnswer);

  if (correct) {
    // Grant bypass
    const newState: ChallengeState = {
      lastBypassAt: Date.now(),
      failedAttempts: 0,
      currentChallenge: null,
    };
    await saveChallengeState(newState);

    logger.info('Challenge completed successfully');

    return {
      correct: true,
      bypassGranted: true,
      bypassDurationSeconds: CHALLENGE_BYPASS_DURATION_SECONDS,
      newState,
    };
  } else {
    // Wrong answer
    const newState: ChallengeState = {
      ...state,
      failedAttempts: state.failedAttempts + 1,
      currentChallenge: null, // Clear challenge, user needs to request new one
    };
    await saveChallengeState(newState);

    logger.info('Challenge failed', {
      failedAttempts: newState.failedAttempts,
    });

    return {
      correct: false,
      bypassGranted: false,
      bypassDurationSeconds: 0,
      newState,
    };
  }
}

/**
 * Check if bypass is currently active
 */
export async function isBypassActive(): Promise<boolean> {
  const settings = await getSettings();

  if (!settings.challenge.enabled) {
    return false; // Challenge mode disabled, use default bypass behavior
  }

  if (settings.challenge.disableBypassEntirely) {
    return false; // Bypass is never allowed
  }

  const state = await getChallengeState();

  if (state.lastBypassAt === null) {
    return false;
  }

  const bypassEnd =
    state.lastBypassAt + CHALLENGE_BYPASS_DURATION_SECONDS * 1000;
  return Date.now() < bypassEnd;
}

/**
 * Get remaining bypass time in seconds
 */
export async function getBypassRemainingSeconds(): Promise<number> {
  const settings = await getSettings();

  if (!settings.challenge.enabled) {
    return 0;
  }

  const state = await getChallengeState();

  if (state.lastBypassAt === null) {
    return 0;
  }

  const bypassEnd =
    state.lastBypassAt + CHALLENGE_BYPASS_DURATION_SECONDS * 1000;
  const remaining = bypassEnd - Date.now();

  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

// ========================================
// Lockdown Mode Functions
// ========================================

import { hashPin, verifyPin, isValidPinFormat } from '@/shared/utils/crypto';
import { DEFAULT_LOCKDOWN_STATE } from '@/shared/constants';
import { getLocalDateString } from '@/shared/utils/date';
import type {
  LockdownState,
  LockdownVerifyPinResult,
  EmergencyBypassCheckResult,
} from '@/shared/types';

/**
 * Get lockdown state from storage
 */
export async function getLockdownState(): Promise<LockdownState> {
  try {
    const result = await browser.storage.local.get(STORAGE_KEYS.LOCKDOWN_STATE);
    const state = result[STORAGE_KEYS.LOCKDOWN_STATE] as
      | LockdownState
      | undefined;
    return state ?? DEFAULT_LOCKDOWN_STATE;
  } catch {
    return DEFAULT_LOCKDOWN_STATE;
  }
}

/**
 * Save lockdown state to storage
 */
async function saveLockdownState(state: LockdownState): Promise<void> {
  await browser.storage.local.set({
    [STORAGE_KEYS.LOCKDOWN_STATE]: state,
  });
}

/**
 * Set or update the lockdown PIN
 */
export async function setLockdownPin(
  pin: string,
  currentPin?: string
): Promise<void> {
  const settings = await getSettings();

  // Validate PIN format
  if (!isValidPinFormat(pin)) {
    throw new Error('PIN must be 4-8 digits');
  }

  // If PIN already exists, verify current PIN
  if (settings.lockdown.pinHash !== null) {
    if (!currentPin) {
      throw new Error('Current PIN required to change PIN');
    }
    const isValid = await verifyPin(currentPin, settings.lockdown.pinHash);
    if (!isValid) {
      throw new Error('Current PIN is incorrect');
    }
  }

  // Hash and save new PIN
  const pinHash = await hashPin(pin);
  await updateSettings({
    lockdown: {
      pinHash,
    },
  });

  logger.info('Lockdown PIN set/updated');
}

/**
 * Verify a lockdown PIN
 */
export async function verifyLockdownPin(
  pin: string
): Promise<LockdownVerifyPinResult> {
  const settings = await getSettings();

  if (settings.lockdown.pinHash === null) {
    return { valid: false };
  }

  const valid = await verifyPin(pin, settings.lockdown.pinHash);
  return { valid };
}

/**
 * Activate lockdown mode
 */
export async function activateLockdown(pin: string): Promise<LockdownState> {
  const settings = await getSettings();

  // Verify PIN
  if (settings.lockdown.pinHash === null) {
    throw new Error('PIN not set. Please set a PIN first.');
  }

  const isValid = await verifyPin(pin, settings.lockdown.pinHash);
  if (!isValid) {
    throw new Error('Invalid PIN');
  }

  // Activate lockdown
  const state: LockdownState = {
    isActive: true,
    activatedAt: Date.now(),
    emergencyBypassRequestedAt: null,
  };

  await saveLockdownState(state);
  logger.info('Lockdown mode activated');

  return state;
}

/**
 * Deactivate lockdown mode
 */
export async function deactivateLockdown(pin: string): Promise<LockdownState> {
  const settings = await getSettings();
  const currentState = await getLockdownState();

  if (!currentState.isActive) {
    return currentState; // Already inactive
  }

  // Verify PIN
  if (settings.lockdown.pinHash === null) {
    throw new Error('PIN not set');
  }

  const isValid = await verifyPin(pin, settings.lockdown.pinHash);
  if (!isValid) {
    throw new Error('Invalid PIN');
  }

  // Deactivate lockdown
  const state: LockdownState = {
    isActive: false,
    activatedAt: null,
    emergencyBypassRequestedAt: null,
  };

  await saveLockdownState(state);
  logger.info('Lockdown mode deactivated');

  return state;
}

/**
 * Request emergency bypass (starts the countdown)
 */
export async function requestEmergencyBypass(): Promise<LockdownState> {
  const currentState = await getLockdownState();

  if (!currentState.isActive) {
    throw new Error('Lockdown is not active');
  }

  if (currentState.emergencyBypassRequestedAt !== null) {
    // Already requested, return current state
    return currentState;
  }

  // Request emergency bypass
  const state: LockdownState = {
    ...currentState,
    emergencyBypassRequestedAt: Date.now(),
  };

  await saveLockdownState(state);
  logger.info('Emergency bypass requested');

  return state;
}

/**
 * Check emergency bypass status
 */
export async function checkEmergencyBypass(): Promise<EmergencyBypassCheckResult> {
  const settings = await getSettings();
  const currentState = await getLockdownState();

  if (!currentState.isActive) {
    return {
      requested: false,
      ready: false,
      remainingSeconds: 0,
    };
  }

  if (currentState.emergencyBypassRequestedAt === null) {
    return {
      requested: false,
      ready: false,
      remainingSeconds: settings.lockdown.emergencyBypassMinutes * 60,
    };
  }

  const elapsedMs = Date.now() - currentState.emergencyBypassRequestedAt;
  const requiredMs = settings.lockdown.emergencyBypassMinutes * 60 * 1000;
  const remainingMs = Math.max(0, requiredMs - elapsedMs);
  const remainingSeconds = Math.ceil(remainingMs / 1000);
  const ready = remainingMs <= 0;

  // If ready, automatically deactivate lockdown
  if (ready) {
    const newState: LockdownState = {
      isActive: false,
      activatedAt: null,
      emergencyBypassRequestedAt: null,
    };
    await saveLockdownState(newState);
    logger.info('Emergency bypass completed, lockdown deactivated');
  }

  return {
    requested: true,
    ready,
    remainingSeconds,
  };
}

/**
 * Check if lockdown mode is currently active
 */
export async function isLockdownActive(): Promise<boolean> {
  const state = await getLockdownState();
  return state.isActive;
}

/**
 * Check if a PIN has been set
 */
export async function hasLockdownPinSet(): Promise<boolean> {
  const settings = await getSettings();
  return settings.lockdown.pinHash !== null;
}
