import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { buildGuardedCsv } from '../../lib/csv-escape.ts'
import { toCsv } from '../../lib/csv.ts'

test('buildGuardedCsv neutralises formula cells, keeps numbers, quotes commas', () => {
  const csv = buildGuardedCsv(['Name', 'Qty'], [['=HYPERLINK("http://x")', -5], ['@SUM(1)', 3], ['a,b', 1.5], ['+cmd', '-2.5']])
  assert.equal(csv.split('\n')[1], `"'=HYPERLINK(""http://x"")",-5`)
  assert.equal(csv.split('\n')[2], "'@SUM(1),3")
  assert.equal(csv.split('\n')[3], '"a,b",1.5')
  assert.equal(csv.split('\n')[4], "'+cmd,-2.5")
})

test('the shared guard is the one toCsv uses', () => {
  assert.equal(toCsv([{ a: '=1+1' }], ['a']), 'a\r\n\'=1+1')
})

for (const file of [
  'app/(dashboard)/manufacturing/manufacturing-client.tsx',
  'app/(dashboard)/analytics/product-profitability/product-profitability-client.tsx',
]) {
  test(`${file} builds its CSV through the guarded helper`, () => {
    const src = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.match(src, /buildGuardedCsv\(/)
    assert.doesNotMatch(src, /\]\.join\(','\)/, 'no hand-joined CSV rows')
    assert.doesNotMatch(src, /`"\$\{r\.(name|productName)/, 'no hand-quoted free-text cells')
  })
}

test('REGRESSION: the formula guard is injective (a stored leading apostrophe never collides with a guarded value)', () => {
  const enc = (v: string) => toCsv([{ n: v }], ['n'])
  assert.notEqual(enc('\tx'), enc("'\tx"))
  assert.equal(enc('=x'), "n\r\n'=x")
  assert.equal(enc("'=x"), "n\r\n''=x")
  assert.equal(enc("''=x"), "n\r\n'''=x")
  // Unaffected: plain text, numbers, and apostrophes not followed by a formula character.
  assert.equal(enc("'quoted"), "n\r\n'quoted")
  assert.equal(enc("'-5"), "n\r\n'-5")
  assert.equal(enc('-5'), 'n\r\n-5')
  const inputs = ['=x', "'=x", "''=x", '\tx', "'\tx", '@a', "'@a", '+1', "'+1", '-5', "'-5", "'a", 'a', '']
  assert.equal(new Set(inputs.map(enc)).size, inputs.length)
})
