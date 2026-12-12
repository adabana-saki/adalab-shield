import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * The E2E suite loads the dedicated E2E build (`pnpm build:chrome-e2e`),
 * which trusts localhost:5173 as adalab study. It lives in its own directory
 * so it is never confused with the release build in dist/chrome.
 */
export const E2E_EXTENSION_DIR = path.resolve(
  process.cwd(),
  'dist',
  'chrome-e2e'
);
process.env.E2E_EXTENSION_DIR ??= E2E_EXTENSION_DIR;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
});
