/**
 * Qoblex delta sync: a SYSTEM receipt of a foreign-currency order is valued from the IMS's own exchange-rate table at the receipt instant and never reaches
 * Xero (no prepayment read, no prepayment-lock read or write), even with Xero sync on and per-event purchase FX on (the held-outbound rule).
 * The Xero modules are replaced by recorders that fail the test if they are touched; the transaction client is a fake.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test, { mock } from 'node:test'

const xeroCalls: string[] = []
mock.module('@/lib/connectors/xero/prepayments', {
  namedExports: {
    XERO_PREPAYMENTS_PAGE_SIZE: 100,
    XERO_PREPAYMENT_READ_TIMEOUT_MS: 20_000,
    readXeroSupplierPrepaymentsByReference: async (reference: string) => { xeroCalls.push(`prepayments:${reference}`); throw new Error('Xero must not be called') },
  },
})
mock.module('@/lib/connectors/xero/contacts', {
  namedExports: {
    findXeroContactReadOnly: async () => { xeroCalls.push('contact'); throw new Error('Xero must not be called') },
    storeContactId: async () => { xeroCalls.push('storeContactId'); throw new Error('Xero must not be called') },
  },
})

const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8')

test('a system receipt values the goods at the fx_rates row at the receipt instant, with Xero sync on, and touches no connector and no lock', async () => {
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const { resolveReceiptFxValuation } = await import('../../lib/domain/purchasing/purchase-receipt-fx.ts')
  const queried: Date[] = []
  const settings: Record<string, string> = { purchase_event_fx_rates_enabled: 'true', xero_sync_enabled: 'true', xero_realised_fx_gain_loss_account: '1', xero_purchase_price_variance_account: '2' }
  const lockReads: string[] = []
  const tx = {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => (settings[where.key] !== undefined ? { value: settings[where.key] } : null),
      findMany: async () => [],
    },
    organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) },
    purchaseOrder: { findUnique: async () => ({ reference: 'PO-1', currency: 'USD', subtotalForeign: new Prisma.Decimal(100), lines: [{ id: 'l1', unitCostForeign: new Prisma.Decimal(10), totalForeign: new Prisma.Decimal(100) }] }) },
    purchaseOrderFxLock: { findUnique: async () => { lockReads.push('lock'); return null }, updateMany: async () => { lockReads.push('lock-write') } },
    fxRate: {
      groupBy: async (args: { where: { fetchedAt: { lte: Date } } }) => { queried.push(args.where.fetchedAt.lte); return [{ toCurrency: 'USD', _max: { fetchedAt: new Date('2026-12-20T08:00:00Z') } }] },
      findMany: async () => [{ fromCurrency: 'GBP', toCurrency: 'USD', rate: new Prisma.Decimal('1.25'), fetchedAt: new Date('2026-12-20T08:00:00Z'), source: 'aelia', manualOverride: false, seq: 1 }],
      findFirst: async () => null,
    },
  }
  const at = new Date('2026-12-20T09:30:00.123Z')
  const valuation = await resolveReceiptFxValuation(tx as never, { poId: 'po1', at, checks: new Map(), tableRateOnly: true })
  assert.ok(valuation)
  assert.equal(valuation.source, 'FX_TABLE')
  assert.equal(valuation.rateToBase.toString(), '1.25')
  assert.equal(valuation.goodsUnitCostBaseByLine.get('l1')?.toString(), '8')
  assert.equal(valuation.lockId, null)
  assert.equal(valuation.fallbackNotice, null)
  assert.deepEqual(queried.map((d) => d.toISOString()), [at.toISOString()])
  assert.deepEqual(lockReads, [], 'the prepayment lock is neither read nor written')
  assert.deepEqual(xeroCalls, [], 'no connector function was called')
})

test('without the policy the same order refuses for want of a Xero check (the normal path is unchanged)', async () => {
  const { resolveReceiptFxValuation } = await import('../../lib/domain/purchasing/purchase-receipt-fx.ts')
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const tx = {
    setting: { findUnique: async ({ where }: { where: { key: string } }) => ({ value: where.key === 'purchase_event_fx_rates_enabled' || where.key === 'xero_sync_enabled' ? 'true' : '1' }), findMany: async () => [] },
    organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) },
    purchaseOrder: { findUnique: async () => ({ reference: 'PO-1', currency: 'USD', subtotalForeign: new Prisma.Decimal(100), lines: [] }) },
    purchaseOrderFxLock: { findUnique: async () => null },
    fxRate: { groupBy: async () => [], findMany: async () => [], findFirst: async () => null },
  }
  await assert.rejects(() => resolveReceiptFxValuation(tx as never, { poId: 'po1', at: new Date(), checks: new Map() }), /was not read before this receipt/)
})

test('a system receipt with no rate at the receipt instant refuses (the port skips it and retries)', async () => {
  const { resolveReceiptFxValuation } = await import('../../lib/domain/purchasing/purchase-receipt-fx.ts')
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const tx = {
    setting: { findUnique: async ({ where }: { where: { key: string } }) => ({ value: where.key === 'purchase_event_fx_rates_enabled' || where.key === 'xero_sync_enabled' ? 'true' : '1' }), findMany: async () => [] },
    organisation: { findFirst: async () => ({ baseCurrency: 'GBP' }) },
    purchaseOrder: { findUnique: async () => ({ reference: 'PO-1', currency: 'USD', subtotalForeign: new Prisma.Decimal(100), lines: [] }) },
    purchaseOrderFxLock: { findUnique: async () => null },
    fxRate: { groupBy: async () => [], findMany: async () => [], findFirst: async () => null },
  }
  await assert.rejects(() => resolveReceiptFxValuation(tx as never, { poId: 'po1', at: new Date(), checks: new Map(), tableRateOnly: true }), /exchange-rate table/)
  assert.deepEqual(xeroCalls, [])
})

test('the action honours the table-only policy ONLY for a system actor and skips the Xero pre-read with it; the port asks for it', () => {
  const action = read('app/actions/purchase-orders.ts').slice(read('app/actions/purchase-orders.ts').indexOf('export async function receivePurchaseOrder('))
  assert.match(action, /const fxFromRateTableOnly = system\?\.systemImportToken === SYSTEM_IMPORT && options\?\.fxFromRateTableOnly === true/)
  // The one other condition: a receipt of supplier replacements only, which is valued at no rate at all. It means exactly "no line has ordered units left".
  assert.match(action, /const replacementOnly = \[\.\.\.receiveByPoLine\.keys\(\)\]\.every\(\(poLineId\) => requirePoLineOutstandingQty\(earlyOutstanding, poLineId\)\.ordinary\.lte\(0\)\)/)
  assert.match(action, /if \(!alreadyCommitted && !fxFromRateTableOnly && !replacementOnly\) \{\s*try \{[^]*?purchaseFxChecks = await preparePurchaseReceiptFx\(\[id\]/)
  assert.match(action, /resolveReceiptFxValuation\(tx, \{ poId: id, at: receiptInstant, checks: purchaseFxChecks, tableRateOnly: fxFromRateTableOnly \}\)/)
  assert.match(read('lib/qoblex-delta/apply-ims.ts'), /receiptAt, fxFromRateTableOnly: true \}/)
})
