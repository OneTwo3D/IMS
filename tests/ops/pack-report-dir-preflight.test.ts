import assert from 'node:assert/strict'
import test from 'node:test'

import { checkPackReportDir, type PreflightCheck } from '../../lib/ops/production-preflight'

const run = (env: Record<string, string | undefined>) => {
  const checks: PreflightCheck[] = []
  checkPackReportDir(checks, env)
  return checks.map((check) => check.status)
}
const STATE = '/var/lib/onetwoinventory'

test('the pack report directory preflight: valid, invalid, and the container layout', () => {
  assert.deepEqual(run({}), ['pass'], 'outside the container an unset variable falls back to the default')
  assert.deepEqual(run({ RECONCILIATION_PACK_REPORT_DIR: '/data/pack' }), ['pass'])
  for (const bad of ['', 'relative', '/']) assert.deepEqual(run({ RECONCILIATION_PACK_REPORT_DIR: bad }), ['fail'], JSON.stringify(bad))
  const container = { BACKUP_DIR: `${STATE}/backups` }
  assert.deepEqual(run({ ...container, RECONCILIATION_PACK_REPORT_DIR: `${STATE}/reconciliation-pack-reports` }), ['pass'])
  assert.deepEqual(run({ ...container, RECONCILIATION_PACK_REPORT_DIR: '/tmp/ims-pack-reports' }), ['fail'])
  assert.deepEqual(run({ ...container, RECONCILIATION_PACK_REPORT_DIR: `${STATE}/../tmp/x` }), ['fail'])
  assert.deepEqual(run(container), ['fail'], 'in the container layout an unset variable would send the chain to the default')
})
