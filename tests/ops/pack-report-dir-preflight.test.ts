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
  // The stage unit shares the /var/lib/onetwoinventory paths but is not a container: no marker, nothing enforced.
  assert.deepEqual(run({ BACKUP_DIR: `${STATE}/backups` }), ['pass'], 'stage-like: state paths, no marker, variable unset')
  assert.deepEqual(run({ BACKUP_DIR: `${STATE}/backups`, RECONCILIATION_PACK_REPORT_DIR: '/data/pack' }), ['pass'])
  const container = { IMS_RUNTIME: 'container' }
  assert.deepEqual(run({ ...container, RECONCILIATION_PACK_REPORT_DIR: `${STATE}/reconciliation-pack-reports` }), ['pass'])
  assert.deepEqual(run({ ...container, BACKUP_DIR: '/elsewhere/backups', RECONCILIATION_PACK_REPORT_DIR: '/tmp/ims-pack-reports' }), ['fail'], 'a moved BACKUP_DIR does not hide it')
  assert.deepEqual(run({ ...container, RECONCILIATION_PACK_REPORT_DIR: `${STATE}/../tmp/x` }), ['fail'])
  assert.deepEqual(run({ ...container, RECONCILIATION_PACK_REPORT_DIR: 'relative' }), ['fail'])
  assert.deepEqual(run(container), ['fail'], 'in the container an unset variable would send the chain to the default')
  assert.deepEqual(run({ RECONCILIATION_PACK_REPORT_DIR: '/data/pack ' }), ['fail'], 'trailing whitespace is invalid')
})
