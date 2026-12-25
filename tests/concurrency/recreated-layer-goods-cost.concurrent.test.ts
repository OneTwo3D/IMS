import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
import type { XeroSupplierPrepayment, XeroSupplierPrepaymentRead } from '@/lib/connectors/xero/prepayments'
import * as fixtures from './po-landed-fixtures'

/**
 * A layer recreated from another (a stock transfer, a refund restock) keeps the receipt's own goods cost and rate, so a supplier return or a freight
 * recalculation of the moved units still uses them. Real PostgreSQL, the real receipt, transfer, restock, recalculation and supplier return.
 * The order is foreign at PO rate 1.25 (goods 5.00 GBP a unit); receipts here are locked at other rates, so any fall-back to the PO rate shows.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const TENANT = 'tenant-layerfx'

const ledger: { calls: string[]; answer: (reference: string) => XeroSupplierPrepaymentRead } = {
  calls: [],
  answer: () => ({ ok: true, tenantId: TENANT, prepayments: [] }),
}
mock.module('@/lib/connectors/xero/prepayments', {
  namedExports: {
    XERO_PREPAYMENTS_PAGE_SIZE: 100,
    XERO_PREPAYMENT_READ_TIMEOUT_MS: 20_000,
    readXeroSupplierPrepaymentsByReference: async (reference: string) => {
      ledger.calls.push(reference)
      return ledger.answer(reference)
    },
  },
})
/** MED-6: the read-only Xero contact lookup the supplier link is confirmed through (nothing here reaches Xero either). */
const contactLedger: { calls: number; answer: () => { success: true; contactId: string | null; tenantId?: string } | { success: false; error: string } } = {
  calls: 0,
  answer: () => ({ success: true, contactId: null }),
}
mock.module('@/lib/connectors/xero/contacts', {
  namedExports: {
    findXeroContactReadOnly: async () => { contactLedger.calls += 1; return contactLedger.answer() },
    storeContactId: async (contactId: string, tenantId: string, ref: { supplierId: string }) => {
      const { db } = await import('@/lib/db')
      await db.supplier.update({ where: { id: ref.supplierId }, data: { accountingContactId: contactId, accountingContactProvenance: `xero:${tenantId}` } })
    },
  },
})
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

const { loadEnv, enableStockReceiptPosting, uid, seedPo, receive } = fixtures

const SWITCH = 'purchase_event_fx_rates_enabled'
const PO_RATE = '1.25'
/** seedPo's unit cost in base (5) at PO_RATE: 6.25 foreign. */
const UNIT_FOREIGN = '6.25'

async function setSetting(key: string, value: string | null): Promise<void> {
  const { db } = await import('@/lib/db')
  if (value === null) await db.setting.deleteMany({ where: { key } })
  else await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}

async function withSwitch<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
  await setSetting(SWITCH, on ? 'true' : 'false')
  try {
    return await fn()
  } finally {
    await setSetting(SWITCH, 'false')
  }
}

/**
 * A fresh three-letter currency per arm, so no other arm's (or file's) rates can be the latest. Removed with its rates after the file: a `currencies`
 * row left behind makes every later file's scratch-database guard refuse the database as an installed application.
 */
const createdCurrencies: string[] = []
async function freshCurrency(): Promise<string> {
  const { db } = await import('@/lib/db')
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  for (;;) {
    const code = `Q${letters[Math.floor(Math.random() * 26)]}${letters[Math.floor(Math.random() * 26)]}`
    if (await db.currency.findUnique({ where: { code } })) continue
    await db.currency.create({ data: { code, name: `layerfx ${code}`, symbol: code } })
    createdCurrencies.push(code)
    return code
  }
}

async function addRate(currency: string, rate: string, fetchedAt: Date): Promise<void> {
  const { db } = await import('@/lib/db')
  await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: currency, rate, fetchedAt, source: 'aelia' } })
}

type ForeignPo = Awaited<ReturnType<typeof seedPo>> & { currency: string; contactId: string; reference: string }

/**
 * A PO_SENT order from the real creation path (GBP, unit 5), turned into a foreign one at PO_RATE with consistent foreign amounts, and its supplier
 * linked to a Xero contact of TENANT. `withPoRate` adds the PO-date row to fx_rates (a day ago), so a fallback finds it unless a later row exists.
 */
async function seedForeignPo(label: string, qtys: number[], options: { withPoRate?: boolean } = {}): Promise<ForeignPo> {
  const { db } = await import('@/lib/db')
  const po = await seedPo(`fx-${label}`, qtys)
  const currency = await freshCurrency()
  if (options.withPoRate !== false) await addRate(currency, PO_RATE, new Date(Date.now() - 86_400_000))
  const row = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.poId }, select: { reference: true, supplierId: true, subtotalBase: true, totalBase: true, lines: { select: { id: true, totalBase: true } } } })
  await db.purchaseOrder.update({
    where: { id: po.poId },
    data: {
      currency, fxRateToBase: PO_RATE,
      subtotalForeign: row.subtotalBase.mul(PO_RATE).toFixed(4), totalForeign: row.totalBase.mul(PO_RATE).toFixed(4),
    },
  })
  for (const line of row.lines) {
    await db.purchaseOrderLine.update({ where: { id: line.id }, data: { unitCostForeign: UNIT_FOREIGN, totalForeign: line.totalBase.mul(PO_RATE).toFixed(4) } })
  }
  const contactId = `contact-${uid()}`
  await db.supplier.update({ where: { id: row.supplierId }, data: { accountingContactId: contactId, accountingContactProvenance: `xero:${TENANT}` } })
  return { ...po, currency, contactId, reference: row.reference }
}

test.before(async () => {
  if (!RUN) return
  // The switch reads off until the last step is installed (the interlock); these arms exercise the built steps with it on.
  const { setPurchaseEventFxStepsCompleteForTests } = await import('@/lib/domain/purchasing/purchase-event-fx-settings')
  setPurchaseEventFxStepsCompleteForTests(true)
  loadEnv()
  await enableStockReceiptPosting()
  await setSetting('xero_realised_fx_gain_loss_account', '4900')
  await setSetting('xero_purchase_price_variance_account', '5050')
  await setSetting('xero_sync_inventory_adjustment', 'submitted')
  await setSetting(SWITCH, 'false')
})

test.after(async () => {
  if (!RUN || createdCurrencies.length === 0) return
  const { db } = await import('@/lib/db')
  await db.fxRate.deleteMany({ where: { toCurrency: { in: createdCurrencies } } })
  await db.currency.deleteMany({ where: { code: { in: createdCurrencies } } })
})

type Order = ForeignPo

/** W is the order's receiving warehouse; Q (quarantine) and C are the others units are moved to. */
async function extraWarehouse(label: string, type: 'STANDARD' | 'QUARANTINE' = 'STANDARD'): Promise<string> {
  const { db } = await import('@/lib/db')
  return (await db.warehouse.create({ data: { code: `${uid()}-${label}`, name: `layerfx ${label} ${uid()}`, type }, select: { id: true } })).id
}

/** A receipt at `rate` from the exchange-rate table (no prepayment): goods = 6.25 / rate. */
async function receiveAtRate(po: Order, qty: number, rate: string): Promise<void> {
  await addRate(po.currency, rate, new Date())
  await withSwitch(true, async () => {
    const received = await receive(po, po.lines[0]!, qty)
    assert.equal(received.success, true, received.error)
  })
}

async function draftAndDispatch(po: Order, from: string, to: string, qty: number): Promise<{ id: string; lineId: string }> {
  const { db } = await import('@/lib/db')
  const { createTransfer, dispatchTransfer } = await import('@/app/actions/transfers')
  const reference = `LFX-${uid()}`
  const line = po.lines[0]!
  const created = await createTransfer(from, to, [{ productId: line.productId, sku: line.sku, productName: line.sku, qty }], undefined, reference)
  assert.equal(created.success, true, created.message)
  const row = await db.stockTransfer.findUniqueOrThrow({ where: { reference }, select: { id: true, lines: { select: { id: true } } } })
  const dispatched = await dispatchTransfer(row.id)
  assert.equal(dispatched.success, true, dispatched.message)
  return { id: row.id, lineId: row.lines[0]!.id }
}

async function move(po: Order, from: string, to: string, qty: number): Promise<void> {
  const { receiveTransfer } = await import('@/app/actions/transfers')
  const transfer = await draftAndDispatch(po, from, to, qty)
  const received = await receiveTransfer(transfer.id)
  assert.equal(received.success, true, received.message)
}

async function supplierReturn(po: Order, warehouseId: string, qty: number): Promise<void> {
  const { returnPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const result = await returnPurchaseOrder(po.poId, [{ poLineId: po.lines[0]!.poLineId, qtyReturned: qty, warehouseId }], 'faulty')
  assert.equal(result.success, true, result.error)
}

async function openLayers(po: Order, warehouseId: string) {
  const { db } = await import('@/lib/db')
  const rows = await db.costLayer.findMany({
    where: { productId: po.lines[0]!.productId, warehouseId, remainingQty: { gt: 0 } },
    orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, remainingQty: true, unitCostBase: true, goodsUnitCostBase: true, fxRateToBase: true, fxRateSource: true },
  })
  return rows.map((l) => ({
    id: l.id, qty: Number(l.remainingQty), unit: l.unitCostBase.toString(),
    goods: l.goodsUnitCostBase?.toString() ?? null, rate: l.fxRateToBase?.toString() ?? null, source: l.fxRateSource,
  }))
}
const costs = async (po: Order, warehouseId: string) => (await openLayers(po, warehouseId)).map(({ qty, unit, goods, rate, source }) => ({ qty, unit, goods, rate, source }))

/** The order's GR/IR balance, and the net of the goods-in-transit rows its receipts and returns wrote. */
async function balances(po: Order): Promise<{ grir: string; transit: string }> {
  const { db } = await import('@/lib/db')
  const { sumGrirBalance } = await import('@/lib/domain/accounting/grir-subledger-movement')
  const returns = await db.purchaseReturn.findMany({ where: { poId: po.poId }, select: { id: true } })
  const rows = await db.transitSubledgerMovement.findMany({
    where: { OR: [{ sourceType: 'STOCK_RECEIPT', sourceRef: po.poId }, { sourceType: 'SUPPLIER_RETURN', sourceRef: { in: returns.map((r) => r.id) } }] },
    select: { baseDelta: true },
  })
  assert.ok(rows.length >= 1 + returns.length, `PRECONDITION: the receipts and returns posted to goods-in-transit (${rows.length} rows, ${returns.length} returns)`)
  return {
    grir: (await sumGrirBalance(new Date(Date.now() + 86_400_000), { poId: po.poId })).toString(),
    transit: rows.reduce((sum, row) => sum.add(row.baseDelta), new Prisma.Decimal(0)).toString(),
  }
}

async function freightAndRecalc(po: Order, amountBase: string): Promise<void> {
  const { db } = await import('@/lib/db')
  await db.freightCostLine.create({ data: { poId: po.poId, description: 'late freight', amountForeign: amountBase, amountBase, vatable: false, distributionMethod: 'BY_VALUE', sortOrder: 0 } })
  const { recalculateDirectLandedCosts } = await import('@/lib/domain/purchasing/landed-cost-service')
  await db.$transaction((tx) => recalculateDirectLandedCosts(tx, po.poId, undefined, { triggeredById: null }), { timeout: 60_000, maxWait: 10_000 })
}

// 6.25 foreign at 1.6 = 3.90625 (the PO rate 1.25 would give 5).
const AT_16 = { goods: '3.90625', rate: '1.6', source: 'FX_TABLE' }
const AT_125 = { goods: '5', rate: '1.25', source: 'FX_TABLE' }

test('receipt at its own rate, W -> Q -> W -> Q, supplier return: every recreated layer keeps the goods cost and GR/IR and transit net to zero', SKIP, async () => {
  const po = await seedForeignPo('chain', [8])
  const q = await extraWarehouse('Q', 'QUARANTINE')
  await receiveAtRate(po, 8, '1.6')
  for (const [from, to] of [[po.warehouseId, q], [q, po.warehouseId], [po.warehouseId, q]] as const) {
    await move(po, from, to, 8)
    assert.deepEqual(await costs(po, to), [{ qty: 8, unit: '3.90625', ...AT_16 }], 'moved layer')
  }
  await supplierReturn(po, q, 8)
  assert.deepEqual(await balances(po), { grir: '0', transit: '0' })
})

test('partial transfer receipt: both parts keep the goods cost; return nets to zero', SKIP, async () => {
  const po = await seedForeignPo('partial', [8])
  const q = await extraWarehouse('Q', 'QUARANTINE')
  await receiveAtRate(po, 8, '1.6')
  const transfer = await draftAndDispatch(po, po.warehouseId, q, 8)
  const { receiveTransfer, receiveTransferPartial } = await import('@/app/actions/transfers')
  const part = await receiveTransferPartial(transfer.id, [{ lineId: transfer.lineId, qty: 3 }], uid())
  assert.equal(part.success, true, part.message)
  const rest = await receiveTransfer(transfer.id)
  assert.equal(rest.success, true, rest.message)
  assert.deepEqual(await costs(po, q), [{ qty: 3, unit: '3.90625', ...AT_16 }, { qty: 5, unit: '3.90625', ...AT_16 }])
  await supplierReturn(po, q, 8)
  assert.deepEqual(await balances(po), { grir: '0', transit: '0' })
})

test('two receipts at different rates in one transfer: each recreated layer keeps its own; returns take each at its own', SKIP, async () => {
  const po = await seedForeignPo('two-rates', [8])
  const q = await extraWarehouse('Q')
  await receiveAtRate(po, 4, '1.6')
  await receiveAtRate(po, 4, '1.25')
  await move(po, po.warehouseId, q, 6)
  assert.deepEqual(await costs(po, q), [{ qty: 4, unit: '3.90625', ...AT_16 }, { qty: 2, unit: '5', ...AT_125 }])
  await supplierReturn(po, q, 5) // 4 at 3.90625 + 1 at 5 = 20.625 of the 35.625 received
  assert.equal((await balances(po)).grir, '15')
  await supplierReturn(po, q, 1)
  await supplierReturn(po, po.warehouseId, 2)
  assert.deepEqual(await balances(po), { grir: '0', transit: '0' })
})

test('dispatch cancelled: the restored layer keeps the goods cost', SKIP, async () => {
  const po = await seedForeignPo('cancel', [4])
  const q = await extraWarehouse('Q')
  await receiveAtRate(po, 4, '1.6')
  const transfer = await draftAndDispatch(po, po.warehouseId, q, 4)
  const { cancelDispatchedTransfer } = await import('@/app/actions/transfers')
  const cancelled = await cancelDispatchedTransfer(transfer.id)
  assert.equal(cancelled.success, true, cancelled.message)
  assert.deepEqual(await costs(po, po.warehouseId), [{ qty: 4, unit: '3.90625', ...AT_16 }])
  await supplierReturn(po, po.warehouseId, 4)
  assert.deepEqual(await balances(po), { grir: '0', transit: '0' })
})

test('freight billed after the move: the moved units take the freight share on top of their own goods cost; GR/IR nets to zero', SKIP, async () => {
  const po = await seedForeignPo('freight', [8])
  const q = await extraWarehouse('Q')
  await receiveAtRate(po, 4, '1.6')
  await receiveAtRate(po, 4, '1.25')
  await move(po, po.warehouseId, q, 8)
  await freightAndRecalc(po, '16.0000') // 2.00 a unit
  assert.deepEqual(await costs(po, q), [{ qty: 4, unit: '5.90625', ...AT_16 }, { qty: 4, unit: '7', ...AT_125 }])
  await move(po, q, po.warehouseId, 8) // and again after the recalculation
  await supplierReturn(po, po.warehouseId, 8)
  assert.equal((await balances(po)).grir, '0')
})

/** The single writer of every customer-return restock, fed the row the refund builds from the dispatch snapshot. */
async function restock(po: Order, sourceCostLayerId: string, poLineId: string | null, qty: number, warehouseId: string): Promise<void> {
  const { db } = await import('@/lib/db')
  const { applyReturnInboundStockTx } = await import('@/lib/domain/sales/refund-service')
  const source = await db.costLayer.findUniqueOrThrow({ where: { id: sourceCostLayerId }, select: { unitCostBase: true } })
  await db.$transaction((tx) => applyReturnInboundStockTx(tx, {
    referenceType: 'WmsReturnsInbox', referenceId: `lfx-${uid()}`, warehouseId, note: 'layerfx restock',
    rows: [{ productId: po.lines[0]!.productId, qty, unitCostBase: source.unitCostBase, sourceCostLayerId, poLineId }],
  }))
}

/** Take units out the way a sale does (FIFO), so a restock can put them back. */
async function sell(po: Order, warehouseId: string, qty: number): Promise<void> {
  const { db } = await import('@/lib/db')
  const { consumeFifoLayersStrict } = await import('@/lib/cost-layers')
  const key = { productId_warehouseId: { productId: po.lines[0]!.productId, warehouseId } }
  await db.$transaction(async (tx) => {
    await consumeFifoLayersStrict(tx, po.lines[0]!.productId, warehouseId, qty)
    await tx.stockLevel.update({ where: key, data: { quantity: { decrement: qty } } })
  })
}

test('customer return restock, of a received layer and of a moved one: the restocked layer keeps the goods cost through a late freight bill and a return', SKIP, async () => {
  const po = await seedForeignPo('restock', [8])
  const q = await extraWarehouse('Q')
  await receiveAtRate(po, 8, '1.6')
  await move(po, po.warehouseId, q, 4)
  const [received] = await openLayers(po, po.warehouseId)
  const [moved] = await openLayers(po, q)
  await sell(po, po.warehouseId, 4)
  await sell(po, q, 4)
  await restock(po, received!.id, po.lines[0]!.poLineId, 4, po.warehouseId)
  await restock(po, moved!.id, null, 4, q)
  assert.deepEqual(await costs(po, po.warehouseId), [{ qty: 4, unit: '3.90625', ...AT_16 }])
  assert.deepEqual(await costs(po, q), [{ qty: 4, unit: '3.90625', ...AT_16 }])
  await freightAndRecalc(po, '16.0000')
  assert.deepEqual(await costs(po, po.warehouseId), [{ qty: 4, unit: '5.90625', ...AT_16 }])
  assert.deepEqual(await costs(po, q), [{ qty: 4, unit: '5.90625', ...AT_16 }])
  await supplierReturn(po, po.warehouseId, 4)
  await supplierReturn(po, q, 4)
  assert.equal((await balances(po)).grir, '0')
})

/**
 * RANDOMISED against an independent model: the model holds, per warehouse, a FIFO queue of lots (quantity, goods cost) built only from the rates it
 * chose itself; after every step the real open layers and the real GR/IR balance must equal it.
 */
test('randomised: receipts at random rates, transfers, partial transfers and supplier returns match an independent model', SKIP, async () => {
  let seed = Number(process.env.LAYERFX_SEED ?? 20261225)
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
  const RATES: Array<[string, string]> = [['1.6', '3.90625'], ['1.25', '5'], ['2.5', '2.5'], ['1', '6.25']]
  for (let run = 0; run < 3; run += 1) {
    const po = await seedForeignPo(`random-${run}`, [40])
    const sites = [po.warehouseId, await extraWarehouse('Q', 'QUARANTINE'), await extraWarehouse('C')]
    const lots = new Map<string, Array<{ qty: number; goods: string }>>(sites.map((id) => [id, []]))
    let received = 0
    let balance = new Prisma.Decimal(0)
    const take = (from: string, qty: number) => {
      const queue = lots.get(from)!
      const taken: Array<{ qty: number; goods: string }> = []
      let left = qty
      while (left > 0) {
        const head = queue[0]!
        const n = Math.min(head.qty, left)
        taken.push({ qty: n, goods: head.goods })
        head.qty -= n
        left -= n
        if (head.qty === 0) queue.shift()
      }
      return taken
    }
    const onHand = (id: string) => lots.get(id)!.reduce((sum, lot) => sum + lot.qty, 0)
    const trail: string[] = []
    for (let step = 0; step < 14; step += 1) {
      const held = sites.filter((id) => onHand(id) > 0)
      const kind = received < 40 && (held.length === 0 || random(4) === 0) ? 'receive' : held.length === 0 ? 'none' : random(3) === 0 ? 'return' : 'move'
      if (kind === 'receive') {
        const qty = Math.min(40 - received, 1 + random(8))
        const [rate, goods] = RATES[random(RATES.length)]!
        await receiveAtRate(po, qty, rate)
        received += qty
        lots.get(po.warehouseId)!.push({ qty, goods })
        balance = balance.add(new Prisma.Decimal(goods).mul(qty))
        trail.push(`receive ${qty}@${rate}`)
      } else if (kind !== 'none') {
        const from = held[random(held.length)]!
        const qty = 1 + random(onHand(from))
        if (kind === 'return') {
          await supplierReturn(po, from, qty)
          for (const lot of take(from, qty)) balance = balance.sub(new Prisma.Decimal(lot.goods).mul(lot.qty))
          trail.push(`return ${qty} from ${sites.indexOf(from)}`)
        } else {
          const others = sites.filter((id) => id !== from)
          const to = others[random(others.length)]!
          const transfer = await draftAndDispatch(po, from, to, qty)
          const { receiveTransfer, receiveTransferPartial } = await import('@/app/actions/transfers')
          const taken = take(from, qty)
          if (qty > 1 && random(2) === 0) {
            const first = 1 + random(qty - 1)
            const part = await receiveTransferPartial(transfer.id, [{ lineId: transfer.lineId, qty: first }], uid())
            assert.equal(part.success, true, part.message)
          }
          const done = await receiveTransfer(transfer.id)
          assert.equal(done.success, true, done.message)
          lots.get(to)!.push(...taken)
          trail.push(`move ${qty} ${sites.indexOf(from)}->${sites.indexOf(to)}`)
        }
      }
      // Compared as quantity per goods cost, so how a receipt splits one lot into two layers does not matter.
      for (const site of sites) {
        const perGoods = (rows: Array<{ qty: number; goods: string | null }>) => rows.reduce<Record<string, number>>((out, row) => ({ ...out, [String(row.goods)]: (out[String(row.goods)] ?? 0) + row.qty }), {})
        assert.deepEqual(perGoods(await openLayers(po, site)), perGoods(lots.get(site)!), `layers, run ${run}: ${trail.join('; ')}`)
      }
      assert.equal((await balances(po)).grir, balance.toString(), `GR/IR, run ${run}: ${trail.join('; ')}`)
    }
    // Everything still on hand goes back: nothing may be left on either account.
    for (const site of sites) if (onHand(site) > 0) await supplierReturn(po, site, onHand(site))
    const end = await balances(po)
    assert.equal(end.grir, '0', trail.join('; '))
    assert.ok(new Prisma.Decimal(end.transit).abs().lte('0.05'), `transit ${end.transit} (2dp journals): ${trail.join('; ')}`)
    console.log(`# run ${run}: ${trail.join('; ')} | transit ${end.transit}`)
  }
})
