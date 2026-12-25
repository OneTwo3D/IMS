import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { judgeFlaggedWarehouses } from '../../scripts/check-default-return-warehouse.mjs'

test('zero or one flagged warehouse passes; several refuse, name the codes and the fix, and say nothing was stopped', () => {
  assert.equal(judgeFlaggedWarehouses([]).ok, true)
  assert.equal(judgeFlaggedWarehouses(['QAR']).ok, true)
  const refused = judgeFlaggedWarehouses(['DEFAULT', 'QAR'])
  assert.equal(refused.ok, false)
  assert.match(refused.message, /DEFAULT, QAR/)
  assert.match(refused.message, /BEFORE deploying, on the running build/)
  assert.match(refused.message, /Settings > Warehouses/)
})

test('scripts/deploy.sh asks it through the migration login, in validate (before fence-writers), pins the window, and tells "several" from "unreadable"', () => {
  const sh = readFileSync('scripts/deploy.sh', 'utf8')
  const asked = sh.indexOf('as_app_user_db node scripts/check-default-return-warehouse.mjs')
  assert.ok(asked > 0, 'asked through as_app_user_db (the login that survives a fence an earlier run left standing)')
  const fenceWriters = sh.indexOf('# @deploy-phase: fence-writers')
  const validate = sh.indexOf('# @deploy-phase: validate')
  assert.ok(validate > 0 && fenceWriters > validate, 'the phase markers this assertion orders against exist')
  assert.ok(asked > validate && asked < fenceWriters, 'asked in the validate phase, before the writers are stopped')
  const block = sh.slice(asked, asked + 2200)
  assert.match(block, /pin_migration_window "The default return warehouse check"/)
  assert.match(block, /\[\[ "\$default_return_rc" -eq 0 \]\] \|\| die "\$\(default_return_warehouse_refusal/)
  const words = sh.slice(sh.indexOf('default_return_warehouse_refusal() {'), sh.indexOf('default_return_warehouse_refusal() {') + 1200)
  assert.match(words, /More than one warehouse is flagged/)
  assert.match(words, /could not be READ/)
})

test('the script exits 1 for several flagged and 2 for an unreadable database, never conflating them', async () => {
  const { spawnSync } = await import('node:child_process')
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ['scripts/check-default-return-warehouse.mjs'], { env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })
  const noUrl = run({})
  assert.equal(noUrl.status, 2)
  assert.match(noUrl.stderr, /UNREADABLE/)
  assert.doesNotMatch(noUrl.stderr, /flagged as the default return warehouse/)
  const unreachable = run({ DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' })
  assert.equal(unreachable.status, 2)
  assert.match(unreachable.stderr, /UNREADABLE/)
})
