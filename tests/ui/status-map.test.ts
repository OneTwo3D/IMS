import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STATUS_MAP, TONE_CLASSES, TONE_META, statusSpec, type StatusDomain } from '@/lib/ui/status'

const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')

test('every status has a tone, an icon and a plain-language word', () => {
  for (const [domain, statuses] of Object.entries(STATUS_MAP)) {
    for (const [code, spec] of Object.entries(statuses)) {
      assert.ok(TONE_CLASSES[spec.tone], `${domain}.${code}: unknown tone ${spec.tone}`)
      assert.ok(spec.icon, `${domain}.${code}: no icon (colour must never be the only cue)`)
      assert.ok(spec.label.trim().length > 0, `${domain}.${code}: no label`)
      assert.doesNotMatch(spec.label, /_/, `${domain}.${code}: label looks like a raw enum`)
    }
  }
})

test('every tone class resolves to a theme token declared in globals.css', () => {
  const tokens = new Set([...css.matchAll(/--color-([a-z0-9-]+):/g)].map((m) => m[1]))
  for (const [tone, classes] of Object.entries(TONE_CLASSES)) {
    for (const cls of Object.values(classes).flatMap((c) => c.split(' '))) {
      const name = cls.replace(/^(bg|text)-/, '')
      if (name === 'white') continue
      assert.ok(tokens.has(name), `${tone}: ${cls} has no --color-${name} in globals.css`)
    }
  }
})

test('every state tone carries an icon and a default word', () => {
  for (const meta of Object.values(TONE_META)) {
    assert.ok(meta.icon)
    assert.ok(meta.label)
  }
})

test('an unknown status falls back to neutral with a readable label and does not throw', () => {
  const spec = statusSpec('salesOrder' satisfies StatusDomain, 'AWAITING_FOO_BAR')
  assert.equal(spec.tone, 'neutral')
  assert.equal(spec.label, 'Awaiting foo bar')
})

test('the maps cover every status of the matching Prisma enums', async () => {
  const e = await import('@/app/generated/prisma/enums')
  const pairs: Array<[StatusDomain, Record<string, string>]> = [
    ['salesOrder', e.SalesOrderStatus],
    ['purchaseOrder', e.PurchaseOrderStatus],
    ['transfer', e.StockTransferStatus],
    ['stockCount', e.StockCountStatus],
    ['manufacturing', e.ProductionOrderStatus],
    ['shipment', e.ShipmentStatus],
    ['productLifecycle', e.ProductLifecycleStatus],
    ['supplierPurchaseOrder', e.PurchaseOrderStatus],
    ['supplierCreditNote', e.SupplierCreditNoteStatus],
    ['accountingSync', e.AccountingSyncStatus],
    ['shoppingSync', e.ShoppingSyncStatus],
    ['wmsPush', e.WmsOrderPushState],
    ['wmsAsn', e.WmsAsnStatus],
    ['returnExpectation', e.ReturnExpectationStatus],
    ['warehouseReturn', e.WmsReturnsInboxStatus],
    ['email', e.EmailOutboxStatus],
    ['paymentMatch', e.XeroPaymentMatchStatus],
    ['wmsSyncJob', e.WmsSyncJobStatus],
    ['wmsMutation', e.WmsMutationOutcome],
    ['returnStage', e.ReturnCaseStage],
  ]
  for (const [domain, enumObj] of pairs) {
    for (const status of Object.values(enumObj)) {
      assert.ok(status in STATUS_MAP[domain], `${domain} map is missing ${status}`)
    }
  }
})

test('a status is a state, never a category tone (cat-1..8 are for tags and chart series)', () => {
  for (const [domain, statuses] of Object.entries(STATUS_MAP)) {
    for (const [code, spec] of Object.entries(statuses)) {
      assert.doesNotMatch(spec.tone, /^cat-/, `${domain}.${code} uses a category tone`)
    }
  }
})

test('a domain never shows one word in two tones, and the supplier portal differs from purchase orders in words only', () => {
  assert.equal(STATUS_MAP.salesOrder.ON_HOLD.label, 'On Hold')
  for (const [status, spec] of Object.entries(STATUS_MAP.supplierPurchaseOrder)) {
    const own = STATUS_MAP.purchaseOrder[status as keyof typeof STATUS_MAP.purchaseOrder]
    assert.equal(spec.tone, own.tone, status)
    assert.equal(spec.icon, own.icon, status)
  }
  for (const domain of Object.keys(STATUS_MAP) as StatusDomain[]) {
    const specs = Object.values(STATUS_MAP[domain]) as Array<{ label: string; tone: string }>
    for (const spec of specs) assert.ok(specs.every((other) => other.label !== spec.label || other.tone === spec.tone), `${domain}: ${spec.label}`)
  }
})

test('the sales order list filter offers every status of the order, on hold included', () => {
  const source = readFileSync(join(process.cwd(), 'app/(dashboard)/sales/so-list-client.tsx'), 'utf8')
  assert.match(source, /const FILTER_STATUSES = Object\.keys\(STATUS_MAP\.salesOrder\)/)
  assert.ok('ON_HOLD' in STATUS_MAP.salesOrder)
})
