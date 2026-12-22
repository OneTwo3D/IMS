import assert from 'node:assert/strict'
import test from 'node:test'
import {
  changedCountLines, countDraftKey, findLineForScan, initialCountFields, isReadyToCheck, parseCountDraft, resyncCountFields, serialiseCountDraft, stockCountStatusLabel, unsavedCountEntries,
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

const fields = (typed: Record<string, string>) => ({ typed, base: initialCountFields(saved).base })

test('unsaved entries are only what differs from the loaded figure, including a cleared figure', () => {
  assert.deepEqual(unsavedCountEntries(fields({ a: '5', b: '3', c: '' }), saved), { b: { typed: '3', base: '' } })
  assert.deepEqual(unsavedCountEntries(fields({ a: '', b: '', c: '' }), saved), { a: { typed: '', base: '5' } })
  assert.deepEqual(unsavedCountEntries(fields({ a: '5.0', b: '', c: '' }), saved), {})
})

test('only changed lines are sent, each with the figure the page loaded', () => {
  assert.deepEqual(changedCountLines(initialCountFields(saved), saved), [])
  assert.deepEqual(changedCountLines(fields({ a: '', b: '3', c: '' }), saved), [
    { lineId: 'a', countedQty: null, loadedQty: 5 },
    { lineId: 'b', countedQty: 3, loadedQty: null },
  ])
})

test('fresh figures replace untouched lines, keep typed ones, and name a typed figure dropped for a newer one', () => {
  const now = [{ id: 'a', countedQty: 5 }, { id: 'b', countedQty: 8 }, { id: 'c', countedQty: 2 }, { id: 'd', countedQty: 1 }]
  const { fields: next, replaced } = resyncCountFields(fields({ a: '6', b: '', c: '9' }), now)
  assert.deepEqual(next.typed, { a: '6', b: '8', c: '2', d: '1' })
  assert.deepEqual(replaced, ['c'])
  assert.deepEqual(changedCountLines(next, now), [{ lineId: 'a', countedQty: 6, loadedQty: 5 }])
})

test('a figure the page itself saved is not reported as replaced', () => {
  const { fields: next, replaced } = resyncCountFields(fields({ a: '5', b: '3.00001', c: '' }), [{ id: 'a', countedQty: 5 }, { id: 'b', countedQty: 3 }, { id: 'c', countedQty: null }])
  assert.deepEqual([replaced, next.typed.b], [[], '3'])
})

test('nothing unsaved serialises to null so the stored draft is cleared', () => {
  assert.equal(serialiseCountDraft({}), null)
})

test('round trip restores unsaved entries, dropping stale lines and entries now saved', () => {
  const stored = serialiseCountDraft({ a: { typed: '7', base: '5' }, b: { typed: '3', base: '' }, gone: { typed: '9', base: '' } })
  assert.deepEqual(parseCountDraft(stored, saved), { restored: { a: '7', b: '3' }, dropped: [] })
  assert.deepEqual(parseCountDraft(stored, [{ id: 'a', countedQty: 7 }, { id: 'b', countedQty: null }]), { restored: { b: '3' }, dropped: [] })
})

test('a draft typed over a figure that has changed since is not restored', () => {
  const stored = serialiseCountDraft({ b: { typed: '3', base: '' } })
  assert.deepEqual(parseCountDraft(stored, [{ id: 'b', countedQty: 8 }]), { restored: {}, dropped: ['b'] })
  // Stored before the base figure was kept: restored only over a blank line.
  const old = JSON.stringify({ v: 1, entries: { a: '7', b: '3' } })
  assert.deepEqual(parseCountDraft(old, saved), { restored: { b: '3' }, dropped: ['a'] })
})

test('malformed stored drafts give nothing', () => {
  for (const bad of [null, '', 'not json', '42', '{}', '{"entries":5}', '{"entries":{"a":7}}']) assert.deepEqual(parseCountDraft(bad, saved), { restored: {}, dropped: [] })
})

test('ready to check: open, has lines, every line counted', () => {
  assert.equal(isReadyToCheck({ status: 'IN_PROGRESS', lineCount: 3, countedCount: 3 }), true)
  assert.equal(isReadyToCheck({ status: 'IN_PROGRESS', lineCount: 3, countedCount: 2 }), false)
  assert.equal(isReadyToCheck({ status: 'DRAFT', lineCount: 0, countedCount: 0 }), false)
  assert.equal(isReadyToCheck({ status: 'COMPLETED', lineCount: 3, countedCount: 3 }), false)
  assert.equal(isReadyToCheck({ status: 'CANCELLED', lineCount: 3, countedCount: 3 }), false)
})
