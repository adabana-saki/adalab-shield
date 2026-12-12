# Privacy Policy

**Last updated: December 2026** (applies to adalab shield v0.2.2 and later)

## Overview

adalab shield is a browser extension by ADA Lab that blocks short-form videos, social media and other distracting sites. Everything it needs works inside your browser. This policy describes exactly what it stores and where data goes.

## Summary

- adalab shield has **no server**. The extension itself makes **no network requests** to any server operated by ADA Lab or by third parties. There are no analytics, ads, telemetry or crash reports.
- Settings, statistics and usage time are stored **only in your browser** (`storage.local`).
- Your settings are copied to your browser's own sync storage (`storage.sync`) **only when you press "Save to cloud"**.
- If the optional **adalab study integration** is on, the extension exchanges a few values (timer state, block counts) with the `https://study.adalabtech.com` page **open in your browser**, as described below.

## What we don't collect

- **No personal information**: no names, email addresses, accounts or other identifiers
- **No browsing history**: the URL of each page is checked locally to decide whether to block it, and is not recorded
- **No analytics or tracking**: no Google Analytics or similar services
- **No telemetry**: no usage statistics or crash reports are sent anywhere

## What is stored locally (`storage.local`)

The following data is stored only on your device (see the next two sections for the only cases where any of it is shared):

| Data                       | What it contains                                                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings                   | Enabled platforms, custom blocked domains, allowlist, schedule, block-page customization, timer / time-limit / challenge settings            |
| Block statistics           | Number of blocks today and in total, per platform, and the date of the last reset                                                            |
| Usage time (time tracking) | Daily active time per supported platform (e.g. YouTube, TikTok, Instagram, X), used for time limits and reports; kept for 90 days by default |
| Timer state                | Focus Mode / Pomodoro state, and the adalab study timer state and current task title received from the adalab study page                     |
| Focus streak               | The dates on which blocking was active                                                                                                       |
| Lockdown / Commitment Lock | A SHA-256 hash of your PIN (never the PIN itself), lock state, and unlock attempt history including any reason you typed                     |

Usage time is recorded per platform (for example "YouTube: 25 minutes on 2026-12-01"), not per page or URL. Only active time is counted: the tab must be in front, its window focused, and you must be using it (recent mouse/keyboard input or a playing video). Nothing is recorded when both reports and time limits are turned off in Options.

## Browser sync (`storage.sync`): only when you ask

When you press **"Save to cloud"** in the Options page, a copy of your **configuration** (enabled platforms, preferences, custom domains, allowlist, schedule, block page, Focus Mode / Pomodoro / time-limit / challenge settings, adalab integration toggle) is written to `storage.sync`. Your browser (for example Chrome, via your Google account) then syncs it to your other signed-in browsers. This is handled by your browser vendor under its own privacy policy; ADA Lab never receives it.

Statistics, usage-time history, the PIN hash and lock state are **never** written to `storage.sync`.

## adalab study integration (optional)

adalab shield can follow the pomodoro timer of the adalab study web app (`https://study.adalabtech.com`, also by ADA Lab). The integration is on by default and can be turned off in Options ("adalab study integration"). It works only while that page is open in your browser, and the exchange happens entirely inside the browser (via `window.postMessage` on that page). The extension does not contact any server for it.

- **Received from the page**: timer phase (focus / break / idle), whether it is running, its end time, and the current task title. These are used to turn blocking on during focus and off during breaks.
- **Given to the page**: your block counts (blocked today, blocked in total, and the date) and the extension's version number, so the page can show that the extension is connected and display "temptations blocked".
- **Popup remote control**: when you press the timer or task buttons in the popup, that command is passed to the page.

Nothing else (settings, browsing history, usage time, custom domains) is given to the page. What the adalab study web app does with the block counts it receives is covered by that service's own privacy policy.

## Data sharing

- The extension sends no data to servers operated by ADA Lab (it has none) or by third parties
- No data is used for advertising
- No data is sold

## Data retention and deletion

- Local data stays on your device until you uninstall the extension or clear its data in your browser. Uninstalling removes all of it.
- Usage-time history older than the retention period is deleted automatically. The period is 90 days by default and can be changed to 30, 60 or 180 days in Options (Reports).
- A copy saved with "Save to cloud" stays in your browser's sync storage until you overwrite it or clear your browser's sync data.

## Permissions

| Permission                     | Why it's needed                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Host permission (`<all_urls>`) | To detect short-video pages, social media sites and the domains you added on any site, show the block screen, and link with adalab study |
| `declarativeNetRequest`        | To block requests to blocked sites before the page loads (rules are created locally from your settings)                                  |
| `storage`                      | To keep settings and statistics in your browser (and to use `storage.sync` only when you press "Save to cloud")                          |
| `alarms`                       | For timers, time limits and schedules                                                                                                    |
| `notifications`                | To tell you when a timer ends or a limit is reached                                                                                      |

The Firefox version requests host permissions only for the supported platforms and adalab study, plus `activeTab` so the popup's "Block this site" button can read the current tab's domain when you open the popup.

## Open source

adalab shield is open source. You can review the code and verify these statements on [GitHub](https://github.com/adabana-saki/adalab-shield).

## Changes to this policy

If this policy changes, we will update the "Last updated" date above and note significant changes in the CHANGELOG.

## Contact

For privacy questions, open an issue on [GitHub Issues](https://github.com/adabana-saki/adalab-shield/issues) with the "privacy" label.
