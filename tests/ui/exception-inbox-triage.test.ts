import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { EXCEPTION_SECTIONS, exceptionCategories, exceptionSection } from '@/lib/domain/sync/exception-sections'
import { filterSectionRows, parseInboxFilters, sectionTypeShown } from '@/lib/domain/sync/exception-filter'
import { loadRecordLinks, outboxPayloadRef, recordKey } from '@/lib/domain/sync/record-links'
import type { ExceptionInboxSummary } from '@/app/actions/sync-exceptions'

const COUNT_KEYS = [...new Set(EXCEPTION_SECTIONS.flatMap((section) => (section.countKey ? [section.countKey] : [])))]

function summaryOf(value: number): ExceptionInboxSummary {
  const counts = Object.fromEntries(COUNT_KEYS.map((key) => [key, value])) as Record<string, number>
  return { ...counts, accountingPostingRefusalsUnconfirmed: value, accountingHandPostClaims: value, total: value * COUNT_KEYS.length } as unknown as ExceptionInboxSummary
}

test('the banner categories name every counted thing once, and add up to the total', () => {
  const summary = summaryOf(3)
  const categories = exceptionCategories(summary)
  assert.equal(categories.length, COUNT_KEYS.length)
  assert.equal(categories.reduce((sum, category) => sum + category.count, 0), summary.total)
  assert.equal(new Set(categories.map((category) => category.title)).size, categories.length)
  assert.deepEqual(exceptionCategories(summaryOf(0)), [])
})

test('section ids are unique and no title or help line uses internal words or tracker ids', () => {
  assert.equal(new Set(EXCEPTION_SECTIONS.map((section) => section.id)).size, EXCEPTION_SECTIONS.length)
  for (const section of EXCEPTION_SECTIONS) {
    assert.doesNotMatch(`${section.title} ${section.help}`, /outbox|dead.?letter|idempoten|payload|cohort|posting refusal|o3d-/i, section.id)
  }
  assert.equal(exceptionSection('refund-parks').connector, 'woocommerce')
})

test('filters come from the address, and an unknown type is ignored', () => {
  assert.deepEqual(parseInboxFilters({ type: 'nonsense', connector: ['xero', 'b'], q: '  SO-1  ' }), { type: '', connector: 'xero', q: 'SO-1' })
  assert.equal(sectionTypeShown(parseInboxFilters({ type: 'double-postage' }), 'double-postage'), true)
  assert.equal(sectionTypeShown(parseInboxFilters({ type: 'double-postage' }), 'outbox-failures'), false)
})

test('rows are narrowed by type, connector and text, including a looked-up order number', () => {
  const rows = [
    { orderId: 'a', orderNumber: 'SO-1', connector: 'one', lastError: 'Timed out' },
    { orderId: 'b', orderNumber: 'SO-2', connector: 'two', lastError: null },
  ]
  const ids = (params: Record<string, string>, extra?: (row: (typeof rows)[number]) => string) =>
    filterSectionRows('wms-push-blocked', rows, parseInboxFilters(params), extra).map((row) => row.orderId)
  assert.deepEqual(ids({}), ['a', 'b'])
  assert.deepEqual(ids({ connector: 'two' }), ['b'])
  assert.deepEqual(ids({ q: 'timed out' }), ['a'])
  assert.deepEqual(ids({ q: 'po-77' }, (row) => (row.orderId === 'b' ? 'PO-77' : '')), ['b'])
  assert.deepEqual(ids({ type: 'outbox-failures' }), [])
  assert.deepEqual(filterSectionRows('refund-parks', [{ id: 'r' }], parseInboxFilters({ connector: 'woocommerce' })).length, 1)
})

test('stored ids become numbers with links; a queued posting is followed to its record; a missing table is not fatal', async () => {
  const client = {
    salesOrder: { findMany: async () => [{ id: 'so1', orderNumber: 'SO-1042' }] },
    accountingSyncLog: { findMany: async () => [{ id: 'log1', referenceType: 'SalesOrder', referenceId: 'so1' }] },
  }
  const ref = outboxPayloadRef({ accountingSyncLogId: 'log1' })
  assert.ok(ref)
  const links = await loadRecordLinks(client, [ref, { type: 'PurchaseOrder', id: 'po1' }, { type: 'DailyBatch', id: 'x' }, null])
  assert.deepEqual(links[recordKey('AccountingSyncLog', 'log1')], { label: 'Order SO-1042', href: '/sales/so1' })
  assert.equal(links[recordKey('PurchaseOrder', 'po1')], undefined)
  assert.equal(outboxPayloadRef({ eventId: 'e' }), null)
  assert.deepEqual(outboxPayloadRef({ orderId: 'so1' }), { type: 'SalesOrder', id: 'so1' })
})

test('a warning to read before an action that cannot be taken back is never folded away', () => {
  const source = readFileSync('app/(dashboard)/sync/exceptions/exceptions-client.tsx', 'utf8')
  for (const id of ['hand-linked', 'held-unknown-asn', 'dispatch-dead-letters', 'double-postage', 'refund-parks', 'open-fee-repayments', 'credit-note-duplicate-holds', 'follow-ups', 'posting-refusals']) {
    assert.match(source, new RegExp(`alwaysShowDetail\\s+\\{\\.\\.\\.heading\\('${id}'\\)\\}`), id)
  }
  assert.match(exceptionSection('hand-linked').help, /cancel the IMS order/)
})

test('every row action reports under a key that some row shows', () => {
  const source = readFileSync('app/(dashboard)/sync/exceptions/exceptions-client.tsx', 'utf8')
  const shown = [...source.matchAll(/status\((?:`|')([a-z-]+)/g)].map((match) => match[1])
  const keys = [...source.matchAll(/runAction\(\s*(?!key: string)([^,]+),/g)].map((match) => match[1].trim())
  assert.ok(keys.length > 20)
  for (const key of keys) {
    // The posting-refusal dialogs pass the id of the row they were opened from.
    if (key === 'target.id') continue
    // The posting-refusal rows are keyed by their own id.
    if (key === 'row.id' && source.includes('{status(row.id)}')) continue
    const prefix = /^[`']([a-z-]+)/.exec(key)?.[1]
    assert.ok(prefix && shown.includes(prefix), `no row shows the result of ${key}`)
  }
})
