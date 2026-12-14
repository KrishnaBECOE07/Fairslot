import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  expect: { timeout: 10000 },
  use: { baseURL: 'http://127.0.0.1:4497', trace: 'retain-on-failure' },
  webServer: {
    command: 'node e2e/start.js',
    url: 'http://127.0.0.1:4497/ready',
  },
});
