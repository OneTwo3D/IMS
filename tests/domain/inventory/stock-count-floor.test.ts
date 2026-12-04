import assert from 'node:assert/strict'
import test from 'node:test'
import {
  countDraftKey, findLineForScan, parseCountDraft, serialiseCountDraft, stockCountStatusLabel, unsavedCountEntries,
} from '@/lib/domain/inventory/stock-count-floor'

const lines = [
  { id: 'a', sku: 'J1-PLA-BLK', productName: 'PLA Black 1kg' },
  { id: 'b', sku: 'J1-PLA-WHT', productName: 'PLA White 1kg' },
  { id: 'c', sku: 'J1-PLA', productName: 'PLA sample' },
]

test('status labels are human wording', () => {
  assert.equal(stockCountStatusLabel('DRAFT'), 'Not started')
  assert.equal(stockCountStatusLabel('IN_PROGRESS'), 'Counting in progress')
  assert.equal(stockCountStatusLabel('COMPLETED'), 'Posted')
  assert.equal(stockCountStatusLabel('CANCELLED'), 'Cancelled')
})

test('scan: exact SKU wins over partial matches, case and whitespace ignored', () => {
  assert.equal(findLineForScan(lines, ' j1-pla ').line?.id, 'c')
  assert.equal(findLineForScan(lines, 'J1-PLA-BLK').line?.id, 'a')
})

test('scan: a unique partial match on SKU or name resolves; several are ambiguous; none is empty', () => {
  assert.equal(findLineForScan(lines, 'white').line?.id, 'b')
  const amb = findLineForScan(lines, '1kg')
  assert.equal(amb.line, null)
  assert.equal(amb.matches, 2)
  assert.deepEqual(findLineForScan(lines, 'nope'), { line: null, matches: 0 })
  assert.deepEqual(findLineForScan(lines, '   '), { line: null, matches: 0 })
})

test('scan: an exact barcode resolves the line', () => {
  const withCodes = [{ id: 'a', sku: 'X-1', barcode: '5012345678900' }, { id: 'b', sku: 'X-2', barcode: '5012345678917' }]
  assert.equal(findLineForScan(withCodes, '5012345678917').line?.id, 'b')
  assert.equal(findLineForScan(withCodes, '50123456789').matches, 0)
})

test('scan: lines without a product name still match on SKU', () => {
  assert.equal(findLineForScan([{ id: 'x', sku: 'ABC-1' }], 'abc').line?.id, 'x')
})

const saved = [{ id: 'a', countedQty: 5 }, { id: 'b', countedQty: null }, { id: 'c', countedQty: null }]

test('draft key is per count', () => {
  assert.notEqual(countDraftKey('1'), countDraftKey('2'))
})

test('unsaved entries are only what differs from saved, including a cleared figure', () => {
  assert.deepEqual(unsavedCountEntries({ a: '5', b: '3', c: '' }, saved), { b: '3' })
  assert.deepEqual(unsavedCountEntries({ a: '', b: '', c: '' }, saved), { a: '' })
  assert.deepEqual(unsavedCountEntries({ a: '5', b: '', c: '' }, saved), {})
})

test('nothing unsaved serialises to null so the stored draft is cleared', () => {
  assert.equal(serialiseCountDraft({}), null)
})

test('round trip restores unsaved entries, dropping stale lines and entries now saved', () => {
  const stored = serialiseCountDraft({ a: '7', b: '3', gone: '9' })
  assert.deepEqual(parseCountDraft(stored, saved), { a: '7', b: '3' })
  assert.deepEqual(parseCountDraft(stored, [{ id: 'a', countedQty: 7 }, { id: 'b', countedQty: null }]), { b: '3' })
})

test('malformed stored drafts give nothing', () => {
  for (const bad of [null, '', 'not json', '42', '{}', '{"entries":5}', '{"entries":{"a":7}}']) assert.deepEqual(parseCountDraft(bad, saved), {})
})
