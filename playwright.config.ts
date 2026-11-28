import { defineConfig, devices } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const preflight = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./scripts/e2e-preflight.mjs', import.meta.url))], {
  cwd: process.cwd(), env: process.env, encoding: 'utf8',
});
if (preflight.status !== 0) throw new Error(preflight.stderr || preflight.stdout || 'E2E preflight failed');

const baseURL = process.env['TENANT_E2E_BASE_URL'];
const storageState = process.env['TENANT_E2E_STORAGE_STATE'];
if (!baseURL || !storageState) throw new Error('E2E preflight must provide base URL and storage state');

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: process.env['TENANT_E2E_REPORT_DIR'] ?? 'playwright-report', open: 'never' }]],
  outputDir: process.env['TENANT_E2E_OUTPUT_DIR'] ?? 'test-results',
  use: {
    baseURL,
    storageState,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    { name: 'mobile-chromium', grep: /@responsive/, use: { ...devices['iPhone 13'], viewport: { width: 390, height: 844 } } },
  ],
});
