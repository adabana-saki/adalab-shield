/**
 * Per-site usage-time tracking + daily time limits E2E
 * Loads the E2E build (dist/chrome-e2e) and verifies, with platform hosts
 * served locally via request routing (no external network):
 *  - foreground time on a tracked site is recorded in storage.local
 *  - the recorded time shows up in the popup ("watching now") and in the
 *    Reports page history
 *  - two foreground tabs never count more than wall-clock time
 *  - an exceeded daily limit shows the block page in the open tab and
 *    redirects new navigations to the network-level block page
 */

import { test, expect, chromium } from '@playwright/test';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const EXT_PATH =
  process.env.E2E_EXTENSION_DIR ??
  path.resolve(process.cwd(), 'dist', 'chrome-e2e');

const TIME_LIMITS_KEY = 'shortshield_time_limits_state';

let context: BrowserContext;
let sw: Worker;
let extId: string;

const fakeSite = (name: string): string =>
  `<!doctype html><html><head><title>${name}</title></head><body><h1>${name}</h1><p>fake page</p></body></html>`;

test.beforeAll(async () => {
  const userDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'adalab-shield-e2e-time-')
  );
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
    ],
  });

  // Serve tracked platform hosts locally.
  await context.route(/^https:\/\/(www\.)?(reddit|twitch)\.(com|tv)\//, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'text/html',
      body: fakeSite(new URL(r.request().url()).hostname),
    })
  );

  sw =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent('serviceworker', { timeout: 15_000 }));
  extId = new URL(sw.url()).hostname;
  // Skip the first-run onboarding wizard on the options page.
  await updateSettings({ onboardingCompleted: true });
});

test.afterAll(async () => {
  await context?.close();
});

type Usage = { platform: string; usedTodayMs: number; lastActiveAt: number };

async function getUsage(platform: string): Promise<number> {
  return sw.evaluate(
    async ({ key, platform }) => {
      const r = await chrome.storage.local.get(key);
      const state = r[key] as { usage: Usage[] } | undefined;
      return (
        state?.usage.find((u) => u.platform === platform)?.usedTodayMs ?? 0
      );
    },
    { key: TIME_LIMITS_KEY, platform }
  );
}

async function openExtensionPage(pathname: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/${pathname}`, {
    waitUntil: 'domcontentloaded',
  });
  return page;
}

async function updateSettings(payload: Record<string, unknown>): Promise<void> {
  const page = await openExtensionPage('src/popup/index.html');
  const res = (await page.evaluate(
    (p) =>
      chrome.runtime.sendMessage({
        type: 'UPDATE_SETTINGS',
        timestamp: Date.now(),
        payload: p,
      }),
    payload
  )) as { success: boolean };
  expect(res.success).toBe(true);
  await page.close();
}

test('foreground time is recorded and shown in the popup and reports', async () => {
  const site = await context.newPage();
  await site.goto('https://www.reddit.com/r/test', {
    waitUntil: 'domcontentloaded',
  });
  await site.bringToFront();

  // Stay "active" (input events) for ~12s
  for (let i = 0; i < 12; i++) {
    await site.mouse.move(10 + i, 10 + i);
    await site.waitForTimeout(1000);
  }

  await expect
    .poll(() => getUsage('reddit'), { timeout: 10_000 })
    .toBeGreaterThan(4_000);
  const used = await getUsage('reddit');
  expect(used).toBeLessThan(20_000);

  // Popup: "watching now" widget shows the platform and elapsed time
  const popup = await openExtensionPage('src/popup/index.html');
  const widget = popup.locator('.active-watching-widget');
  await expect(widget).toBeVisible({ timeout: 10_000 });
  await expect(widget.locator('.active-watching-platform')).toHaveText(
    /Reddit/
  );
  await expect(widget.locator('.active-watching-time')).not.toHaveText('0:00');
  await popup.close();

  // Options dashboard: today's usage card lists the platform
  const options = await openExtensionPage('src/options/index.html');
  await expect(
    options.locator('.time-usage-legend-item', { hasText: 'Reddit' })
  ).toBeVisible({ timeout: 10_000 });

  // Reports page: today's record is listed in the history
  await options
    .locator('.sidebar')
    .getByText('Reports', { exact: true })
    .click();
  await expect(options.locator('.history-row').first()).toBeVisible({
    timeout: 10_000,
  });
  await options.close();
  await site.close();
});

test('two foreground tabs never count more than wall-clock time', async () => {
  const before = await getUsage('twitch');
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto('https://www.twitch.tv/a', { waitUntil: 'domcontentloaded' });
  await b.goto('https://www.twitch.tv/b', { waitUntil: 'domcontentloaded' });
  // Playwright emulates focus for every page, so both tabs are "foreground"
  // and both report activity: only the wall-clock clamp prevents 2x counting.
  for (const p of [a, b]) {
    expect(
      await p.evaluate(
        () => document.hasFocus() && document.visibilityState === 'visible'
      )
    ).toBe(true);
  }
  const start = Date.now();
  for (let i = 0; i < 12; i++) {
    await a.mouse.move(5 + i, 5);
    await b.mouse.move(5 + i, 5);
    await a.waitForTimeout(1000);
  }
  await a.close();
  await b.close();
  const elapsed = Date.now() - start;
  await new Promise((r) => setTimeout(r, 1000));
  const added = (await getUsage('twitch')) - before;
  expect(added).toBeGreaterThan(4_000);
  // Without the wall-clock clamp this would approach 2x elapsed.
  expect(added).toBeLessThanOrEqual(elapsed + 6_000);
});

test('exceeding a daily limit shows the block page', async () => {
  await updateSettings({
    timeLimits: {
      enabled: true,
      blockWhenLimitReached: true,
      warningThresholdPercent: 80,
      limits: [{ platform: 'reddit', dailyLimitMinutes: 1, enabled: true }],
    },
  });

  // Seed today's usage just under the 1-minute limit.
  await sw.evaluate(
    async ({ key }) => {
      const r = await chrome.storage.local.get(key);
      const state = r[key] as
        | { usage: Usage[]; lastResetDate: string }
        | undefined;
      if (state === undefined) throw new Error('no usage state yet');
      const others = state.usage.filter((u) => u.platform !== 'reddit');
      await chrome.storage.local.set({
        [key]: {
          ...state,
          usage: [
            ...others,
            {
              platform: 'reddit',
              usedTodayMs: 57_000,
              lastActiveAt: Date.now() - 60_000,
              date: state.lastResetDate,
            },
          ],
        },
      });
    },
    { key: TIME_LIMITS_KEY }
  );

  const site = await context.newPage();
  await site.goto('https://www.reddit.com/r/limit', {
    waitUntil: 'domcontentloaded',
  });
  await site.bringToFront();
  for (let i = 0; i < 6; i++) {
    await site.mouse.move(20 + i, 20);
    await site.waitForTimeout(1000);
  }

  // The open tab gets the in-page block overlay
  await expect(site.locator('#shortshield-timelimit-overlay')).toBeAttached({
    timeout: 15_000,
  });
  expect(await getUsage('reddit')).toBeGreaterThanOrEqual(60_000);

  // New navigations are redirected to the network-level block page
  const next = await context.newPage();
  await next
    .goto('https://www.reddit.com/r/another', { waitUntil: 'domcontentloaded' })
    .catch(() => undefined);
  await next.waitForTimeout(1000);
  expect(next.url()).toContain('blocked.html');
  await next.close();

  // Raising the limit lifts the overlay immediately
  await updateSettings({
    timeLimits: {
      limits: [{ platform: 'reddit', dailyLimitMinutes: 30, enabled: true }],
    },
  });
  await expect(site.locator('#shortshield-timelimit-overlay')).toHaveCount(0, {
    timeout: 10_000,
  });
  await site.close();
});
