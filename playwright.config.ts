import { defineConfig, devices } from '@playwright/test'
import { config as loadDotenv } from 'dotenv'

loadDotenv({ path: '.env.local', override: false })
loadDotenv({ path: '.env', override: false })
process.env.E2E_ROUTE_SECRET ??= 'e2e-route-secret'
process.env.E2E_TEST_MODE ??= '1'

const PORT = Number(process.env.E2E_PORT ?? 3001)
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`
const webServerURL = `${baseURL.replace(/\/$/, '')}/login`
const webServerTimeout = Number(process.env.E2E_WEB_SERVER_TIMEOUT_MS ?? 120000)
const configuredWorkers = process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : undefined
const configuredRetries = process.env.E2E_RETRIES ? Number(process.env.E2E_RETRIES) : undefined

// Specs that mutate shared integration settings
// (WooCommerce credentials, Mintsoft connection/plugin state, warehouse sync
// flags, etc.). These are unsafe to run in parallel with any other
// spec that reads those settings, so they run inside the dedicated
// `wc-isolated` project AFTER the main chromium project has fully
// completed. Add new integration-setting-mutating specs here, not to the
// main project.
const ISOLATED_SPECS = /(?:stock-sync-drift|woocommerce(?:-[\w-]+)?|mintsoft-workflows|security-workflows|product-editor|product-translations)\.spec\.ts/
// CSV import/export round-trip coverage mutates shared inventory,
// costing, and transfer state across multiple domains. Keep these
// specs out of the main parallel pool so fixture scripts and the dev
// server are not contending across workers.
const CSV_SERIAL_SPECS = /(?:csv-import-workflows|csv-roundtrip-exports)\.spec\.ts/
// Full-chain specs (o3d-lgo): a real Woo order -> the real IMS UI -> the real Xero
// Demo ledger, asserted by reading the document back out of Xero. They must NEVER
// join the parallel pool: processPendingXeroSync() drains the WHOLE pending queue, so
// two concurrent specs would post each other's documents and assert on them. They also
// take a lock that disables stage's connectors for the run window.
const FULL_CHAIN_SPECS = /full-chain\/.*\.spec\.ts/
const CHROMIUM_PARALLEL_IGNORE = new RegExp(
  `${ISOLATED_SPECS.source}|${CSV_SERIAL_SPECS.source}|${FULL_CHAIN_SPECS.source}`,
)

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: configuredRetries ?? (process.env.CI ? 2 : 0),
  workers: configuredWorkers ?? (process.env.CI ? 2 : undefined),
  reporter: process.env.CI ? [['html'], ['list']] : 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'setup',
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        storageState: 'e2e/.auth/admin.json',
      },
      dependencies: ['setup'],
      // Keep WC-setting-mutating specs out of the parallel pool. They
      // run later in `wc-isolated` with serialized ordering.
      testIgnore: CHROMIUM_PARALLEL_IGNORE,
    },
    {
      // Integration-setting-mutating specs. Runs strictly after
      // `chromium` completes (via `dependencies`), and disables
      // intra-file parallelism so no two tests in these specs can
      // race on shared connector state. The app's dev server reads
      // integration credentials and plugin flags per request, so
      // rewriting them while chromium tests are still in flight would
      // silently corrupt those runs — `dependencies` is what prevents that.
      name: 'wc-isolated',
      use: {
        ...devices['Desktop Chrome'],
        storageState: 'e2e/.auth/admin.json',
      },
      dependencies: ['setup', 'chromium'],
      fullyParallel: false,
      testMatch: ISOLATED_SPECS,
    },
    {
      // Shared-state CSV import/export coverage. These tests create
      // products, orders, adjustments, and transfers, then validate
      // exported rows against direct database fixtures. Running them
      // in their own serialized phase avoids parallel worker races and
      // transient dev-server network errors.
      name: 'csv-isolated',
      use: {
        ...devices['Desktop Chrome'],
        storageState: 'e2e/.auth/admin.json',
      },
      dependencies: ['setup', 'chromium'],
      fullyParallel: false,
      workers: 1,
      testMatch: CSV_SERIAL_SPECS,
    },
    {
      // Full-chain: a real Woo order -> the real IMS UI -> the real Xero Demo ledger,
      // asserted by reading the document back out of Xero (o3d-lgo).
      //
      // workers:1 + fullyParallel:false is a CORRECTNESS requirement, not tuning:
      // processPendingXeroSync() drains the WHOLE pending queue, so concurrent specs
      // would post one another's documents and then assert on them.
      //
      // NOT in `dependencies`: this project runs against the dedicated e2e instance
      // (ims-e2e-dev.service, its own DB and Xero app), so it must not be chained
      // behind the local chromium suite. It is opt-in via `npm run e2e:full-chain`,
      // which uses playwright.no-webserver.config.ts — the base webServer here loads
      // .env and would otherwise start a server against the wrong database.
      name: 'full-chain',
      use: {
        ...devices['Desktop Chrome'],
        storageState: 'e2e/.auth/admin.json',
      },
      dependencies: ['setup'],
      fullyParallel: false,
      workers: 1,
      testMatch: FULL_CHAIN_SPECS,
    },
  ],
  webServer: {
    command: `node scripts/clear-stale-next-dev-lock.mjs && npm run db:seed:e2e && node scripts/clear-stale-next-dev-lock.mjs && npm run dev -- --hostname 0.0.0.0 --port ${PORT}`,
    url: webServerURL,
    reuseExistingServer: !process.env.CI,
    timeout: webServerTimeout,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      E2E_TEST_MODE: '1',
      IMS_INSTANCE_ROLE: 'e2e',
      E2E_ROUTE_SECRET: process.env.E2E_ROUTE_SECRET,
      AUTH_URL: baseURL,
      NEXT_PUBLIC_APP_URL: baseURL,
    },
  },
})
