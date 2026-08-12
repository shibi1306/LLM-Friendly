// @ts-check
import { defineConfig, devices } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  projects: [
    {
      name: 'unit',
      testMatch: /unit\/.*\.spec\.mjs/,
      use: {
        // Unit tests run in Node; browser unused except PDF helper
      },
    },
    {
      name: 'e2e-chrome',
      testMatch: /e2e\/.*\.chrome\.spec\.mjs/,
      use: {
        ...devices['Desktop Chrome'],
        headless: false, // Chrome extensions require headed mode
      },
    },
    {
      name: 'e2e-firefox',
      testMatch: /e2e\/.*\.firefox\.spec\.mjs/,
      use: {
        ...devices['Desktop Chrome'],
        channel: 'chromium',
        headless: true,
        launchOptions: {
          args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
        },
      },
    },
  ],
  metadata: {
    root,
  },
});
