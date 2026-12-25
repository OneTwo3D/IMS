import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, mock } from 'node:test'

import { resolveSettingSaveView } from '@/lib/domain/settings/setting-save-outcome'
import { isCrontabAccessDenied, isManualCrontabMessage, MANUAL_CRONTAB_PREFIX } from '@/lib/ops/manual-crontab'

// A server can keep the crontab out of the app's reach on purpose. Saving then reported the raw
// "crontabs/<user>/: fopen: Permission denied" and asked for Save & Apply, which can never work there.

const DENIED = 'crontabs/ims/: fopen: Permission denied'

// A `crontab` on PATH that answers as the real one does under that restriction.
const HARNESS = mkdtempSync(join(tmpdir(), 'manual-crontab-'))
const FAKE = join(HARNESS, 'crontab')
const answer = (diagnostic: string) => {
  writeFileSync(FAKE, `#!/bin/sh\ncat >/dev/null 2>&1 </dev/null\necho '${diagnostic}' >&2\nexit 1\n`)
  chmodSync(FAKE, 0o755)
}
process.env.PATH = `${HARNESS}:${process.env.PATH ?? ''}`
process.env.OTI_CRONTAB_LOCK_PATH = join(HARNESS, 'crontab.lock')
delete process.env.IMS_SCHEDULER_CRONTAB_FILE
after(() => rmSync(HARNESS, { recursive: true, force: true }))

const logged: Array<{ level?: string; description: string }> = []
mock.module('@/lib/db', { namedExports: { db: { setting: { findMany: async () => [] } } } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: { level?: string; description: string }) => { logged.push(entry) } } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/cron-secret', { namedExports: { getCronSecret: async () => 'a'.repeat(40) } })
mock.module('@/lib/public-app-url', { namedExports: { getPublicAppUrl: async () => 'https://ims.example.com' } })
mock.module('@/lib/integration-plugins', { namedExports: { getIntegrationPluginState: async () => ({}), isIntegrationModuleVisible: () => true } })
mock.module('@/lib/cron-jobs', {
  namedExports: {
    getAllCronJobs: () => [
      { slug: 'stock-sync', settingKey: 'stock_sync', module: 'system', label: 'Stock Sync', defaultSchedule: '*/15 * * * *', defaultEnabled: true },
      { slug: 'backup', settingKey: 'backup', module: 'system', label: 'Database Backup', defaultSchedule: '0 1 * * *', defaultEnabled: false },
    ],
    getCronJobsByModule: () => new Map(),
  },
})

test('only a refusal of access counts as a hand-maintained crontab', () => {
  assert.ok(isCrontabAccessDenied(DENIED))
  assert.ok(isCrontabAccessDenied('You (ims) are not allowed to use this program (crontab)'))
  for (const other of ['timed out after 5000ms', 'crontabs/ims/: fopen: Input/output error', 'spawn crontab ENOENT', 'no crontab for ims']) {
    assert.ok(!isCrontabAccessDenied(other), other)
  }
})

test('a save says the crontab is maintained by hand, lists the switched-on jobs and does not ask for Save & Apply', async () => {
  answer(DENIED)
  const { reconcileCrontab } = await import('@/lib/crontab-reconcile')
  const result = await reconcileCrontab()
  assert.equal(result.success, false)
  assert.ok(isManualCrontabMessage(result.error!), result.error)
  assert.match(result.error!, /ask the server administrator/)
  assert.match(result.error!, /Stock Sync \(\*\/15 \* \* \* \*\)/)
  assert.doesNotMatch(result.error!, /Database Backup|fopen/)

  const view = resolveSettingSaveView({ result: { status: 'post-commit-failed', step: 'scheduler', error: result.error! }, what: 'The Public App URL' })
  assert.equal(view.committed, true)
  assert.equal(view.warning, `The Public App URL was SAVED. ${result.error}`)
  assert.equal(logged.at(-1)!.level, 'WARNING', 'a server set up this way is not an error on every save')
})

test('the Scheduler page is told the crontab is maintained by hand', async () => {
  answer(DENIED)
  const { getCrontabStatus } = await import('@/app/actions/cron')
  assert.deepEqual((await getCrontabStatus()).manualCrontab, { jobs: ['Stock Sync (*/15 * * * *)'] })
})

test('any other unreadable crontab is still reported as a failure', async () => {
  answer('crontabs/ims/: fopen: Input/output error')
  const { reconcileCrontab } = await import('@/lib/crontab-reconcile')
  const { getCrontabStatus } = await import('@/app/actions/cron')
  const result = await reconcileCrontab()
  assert.ok(!result.error!.startsWith(MANUAL_CRONTAB_PREFIX))
  assert.match(result.error!, /could not be read, so it was NOT changed/)
  assert.equal((await getCrontabStatus()).manualCrontab, undefined)
})

test('the two save buttons stop offering to apply when the crontab is maintained by hand', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { CronJobsSettings } = await import('@/components/settings/cron-jobs-settings')
  const { ManualCrontabNotice } = await import('@/components/settings/manual-crontab-notice')
  assert.match(renderToStaticMarkup(createElement(CronJobsSettings, { jobs: [] })), /Save &amp; Apply/)
  const manual = renderToStaticMarkup(createElement(CronJobsSettings, { jobs: [], manualCrontab: true }))
  assert.doesNotMatch(manual, /Apply/)
  assert.match(manual, />Save</)
  const notice = renderToStaticMarkup(createElement(ManualCrontabNotice, { jobs: ['Stock Sync (*/15 * * * *)'] }))
  assert.match(notice, /maintained by hand/)
  assert.match(notice, /<li>Stock Sync/)
})
