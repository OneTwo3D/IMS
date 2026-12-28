import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import * as cnValidateNs from '../lib/trade/cn-validate.ts'
import * as hsValidateNs from '../lib/trade/hs-validate.ts'
import * as keywordNs from '../lib/trade/hs-keyword-rules.ts'
import * as flagLabelNs from '../lib/trade/hs-flag-label.ts'

const interop = <T>(ns: T): T => ((ns as { default?: T }).default ?? ns)
const cn = interop(cnValidateNs)
const hs = interop(hsValidateNs)
const keywords = interop(keywordNs)
const { hsFlagLabel } = interop(flagLabelNs)

// 1 January 00:00 in Europe/London is 00:00 UTC (GMT in winter).
const BEFORE = new Date('2026-12-31T23:59:59.999Z')
const AFTER = new Date('2027-01-01T00:00:00.000Z')

const REMOVED = '85051110' // neodymium magnets, ends 31 December 2026
const ADDED = '85051120' // its successor, starts 1 January 2027
const UNCHANGED = '01012100'

test('the list changes at New Year, London time', () => {
  assert.equal(cn.cnListYear(BEFORE), 2026)
  assert.equal(cn.cnListYear(AFTER), 2027)

  assert.equal(cn.isDeclarableCn8(REMOVED, BEFORE), true)
  assert.equal(cn.isDeclarableCn8(REMOVED, AFTER), false)
  assert.equal(cn.isDeclarableCn8(ADDED, BEFORE), false)
  assert.equal(cn.isDeclarableCn8(ADDED, AFTER), true)
  assert.equal(cn.isDeclarableCn8(UNCHANGED, BEFORE), true)
  assert.equal(cn.isDeclarableCn8(UNCHANGED, AFTER), true)

  assert.equal(cn.isCurrentCn8(REMOVED, BEFORE), true)
  assert.equal(cn.isCurrentCn8(REMOVED, AFTER), false)
})

test('a year before the first list uses 2026; a year after the last uses the newest', () => {
  assert.equal(cn.cnListYear(new Date('2025-06-01T00:00:00Z')), 2026)
  assert.equal(cn.cnListYear(new Date('2028-01-01T00:00:00Z')), 2027)
  assert.equal(cn.isDeclarableCn8(ADDED, new Date('2030-06-01T00:00:00Z')), true)
  assert.equal(cn.isDeclarableCn8(REMOVED, new Date('2030-06-01T00:00:00Z')), false)
})

test('each list has the expected code count', () => {
  assert.equal(cn.cnCodeCount(BEFORE), 9791)
  assert.equal(cn.cnCodeCount(AFTER), 9809)
})

test('the date is read at each call, not when the module loads', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BEFORE })
  assert.equal(cn.isDeclarableCn8(REMOVED), true)
  assert.equal(cn.isDeclarableCn8(ADDED), false)
  t.mock.timers.setTime(AFTER.getTime())
  assert.equal(cn.isDeclarableCn8(REMOVED), false)
  assert.equal(cn.isDeclarableCn8(ADDED), true)
})

test('every yearly CSV in the reference folder is loaded', () => {
  const years = readdirSync(join(process.cwd(), 'lib', 'trade', 'cn-reference'))
    .flatMap((name) => /^cn(\d{4})\.csv$/.exec(name)?.[1] ?? [])
    .map(Number)
  assert.ok(years.length >= 2)
  for (const year of years) assert.equal(cn.cnListYear(new Date(Date.UTC(year, 5, 1))), year)
})

test('validateHsCode judges the code against the list of the given date', () => {
  const row = { cnCode: REMOVED, customsDescription: 'neodymium magnet' }
  assert.equal(hs.validateHsCode(row, { at: BEFORE }).declarable, true)
  const after = hs.validateHsCode(row, { at: AFTER })
  assert.equal(after.declarable, false)
  // The stored flag name is a cross-language contract and does not change with the year.
  assert.deepEqual(after.writeBlockingFlags, ['not_in_2026'])
})

test('the flag shown to operators names no year', () => {
  assert.equal(hsFlagLabel('not_in_2026'), 'not in CN list')
  assert.equal(hsFlagLabel('superseded'), 'superseded')
})

test('every keyword-rule code is declarable in both years', () => {
  const codes = [keywords.KEYWORD_DEFAULT_CODE, ...keywords.HS_KEYWORD_RULES.map((r) => r.cnCode)]
  for (const code of codes) {
    assert.equal(cn.isDeclarableCn8(code, BEFORE), true, `${code} (2026)`)
    assert.equal(cn.isDeclarableCn8(code, AFTER), true, `${code} (2027)`)
  }
})
