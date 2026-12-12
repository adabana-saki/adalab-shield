/**
 * Localized block-page label for a platform whose daily time limit is used
 * up, e.g. "Reddit (daily time limit reached)". Used by both the in-page
 * overlay and the network-level block page.
 */

import browser from 'webextension-polyfill';
import type { Platform } from '@/shared/types';

const LABEL_KEYS: Record<Platform, string> = {
  youtube: 'platformYouTube',
  tiktok: 'platformTikTok',
  instagram: 'platformInstagram',
  youtube_full: 'platformYouTubeFull',
  tiktok_full: 'platformTikTokFull',
  instagram_full: 'platformInstagramFull',
  twitter: 'platformTwitter',
  facebook: 'platformFacebook',
  linkedin: 'platformLinkedIn',
  threads: 'platformThreads',
  snapchat: 'platformSnapchat',
  reddit: 'platformReddit',
  discord: 'platformDiscord',
  pinterest: 'platformPinterest',
  twitch: 'platformTwitch',
};

function getMessage(key: string, subs?: string[]): string {
  try {
    return browser.i18n.getMessage(key, subs);
  } catch {
    return '';
  }
}

/** Localized platform display name (falls back to the platform key). */
export function platformDisplayName(platform: Platform): string {
  return getMessage(LABEL_KEYS[platform]) || platform;
}

/** Localized "<platform> (daily time limit reached)" label. */
export function timeLimitBlockLabel(platform: Platform): string {
  const name = platformDisplayName(platform);
  return (
    getMessage('timeLimitBlockLabel', [name]) ||
    `${name} (daily time limit reached)`
  );
}
