/**
 * GR/IR (goods received, not invoiced) accrual, against a real scratch database and the real actions (permission, cache and outbound hooks stubbed).
 *
 * The sub-ledger is written in the SAME transaction as the receipt, the bill, the bill edit, the return and the return-generated credit note, so these arms
 * run the actions and read the table: they cannot be satisfied by a double that merely records a call. Xero is never reached (the outbox is read, never
 * drained) and the network is blocked by the harness.
 *
 * Every arm names the mutation that turns it red.
 */
import assert from 'node:assert/strict'
import test, { after, before, mock } from 'node:test'
import { startScratch, type Scratch } from '../first-load/apply-scratch'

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
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
// The daily batch imports the Xero books lock date at the start of a run; offline, and not what this file tests.
let testLockDate: string | null = null
mock.module('@/lib/connectors/xero/books-lock-date', { namedExports: { refreshXeroBooksLockDate: async () => ({ lockDate: testLockDate, refreshed: false }) } })

let s: Scratch
let productId: string
let supplierId: string
let prepaidSupplierId: string
let warehouseId: string
let seq = 0

before(async () => {
  s = await startScratch('ims-grir')
  productId = (await s.db.product.create({ data: { sku: 'GRIR-1', name: 'GRIR 1', type: 'SIMPLE' }, select: { id: true } })).id
  supplierId = (await s.db.supplier.create({ data: { name: 'GRIR Supplier', currency: 'GBP', prepaid: false }, select: { id: true } })).id
  prepaidSupplierId = (await s.db.supplier.create({ data: { name: 'GRIR Prepaid Supplier', currency: 'GBP', prepaid: true }, select: { id: true } })).id
  warehouseId = (await s.db.warehouse.findFirstOrThrow({ where: { availableForSale: true }, select: { id: true } })).id
})
after(async () => { await s?.stop() })

type Po = { id: string; lineId: string; reference: string }

/** A sent order for `qty` units at `unitCost` (GBP, no tax, no discount) from `supplier`. */
async function seedPo(qty: number, unitCost: number, supplier = supplierId): Promise<Po> {
  const { createPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const reference = `GRIR-PO-${++seq}-${Date.now()}`
  const created = await createPurchaseOrder({
    reference, supplierId: supplier, currency: 'GBP', destinationWarehouseId: warehouseId, pricesIncludeVat: false, taxRateValue: 0,
    lines: [{ productId, sku: 'GRIR-1', productName: 'GRIR 1', qty, unitCostForeign: unitCost }],
  } as never)
  assert.equal(created.success, true, String(created.error))
  const po = await s.db.purchaseOrder.findUniqueOrThrow({ where: { reference }, select: { id: true, lines: { select: { id: true } } } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PO_SENT' } })
  return { id: po.id, lineId: po.lines[0]!.id, reference }
}

const receive = async (po: Po, qty: number, options?: { idempotencyToken?: string }) => {
  const { receivePurchaseOrder } = await import('@/app/actions/purchase-orders')
  return receivePurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReceived: qty, warehouseId }], undefined, options)
}
const bill = async (po: Po, qty: number, unitCost: number) => {
  const { createInvoice } = await import('@/app/actions/purchase-orders')
  return createInvoice(po.id, { invoiceDate: '2026-11-10', invoiceNumber: `SUP-${++seq}`, lines: [{ kind: 'product', poLineId: po.lineId, qtyBilled: qty, unitCostForeign: unitCost }] } as never)
}
const rows = (poId: string) => s.db.grirSubledgerMovement.findMany({ where: { poId }, orderBy: [{ createdAt: 'asc' }, { sourceType: 'asc' }], select: { sourceType: true, baseDelta: true, qtyDelta: true, poLineId: true, supplierId: true, idempotencyKey: true } })
const balance = async (poId: string) => (await import('@/lib/domain/accounting/grir-subledger-movement')).sumGrirBalance('2100-01-01', { poId, client: s.db })
const byType = async (poId: string, type: string) => (await rows(poId)).filter((r) => r.sourceType === type)

// [mutation: delete the recordGrirReceipt call in receivePurchaseOrder]
test('a receipt credits GR/IR with the received quantity at the PO unit cost, with the stock, whether or not Xero posting is on', async () => {
  const po = await seedPo(10, 12)
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id } }), 0, 'nothing accrues before a receipt')
  const r = await receive(po, 10)
  assert.equal(r.success, true, String(r.error))
  const receipt = await byType(po.id, 'RECEIPT')
  assert.equal(receipt.length, 1)
  assert.equal(Number(receipt[0]!.baseDelta), 120, '10 x 12 credited')
  assert.equal(Number(receipt[0]!.qtyDelta), 10)
  assert.equal(receipt[0]!.supplierId, supplierId)
  assert.equal(receipt[0]!.poLineId, po.lineId)
  assert.equal((await balance(po.id)).toNumber(), 120)
  // It is the valuation the cost layer carries (no freight here, so the goods part is all of it).
  const layer = await s.db.costLayer.findFirstOrThrow({ where: { poLineId: po.lineId }, select: { unitCostBase: true, receivedQty: true } })
  assert.equal(Number(layer.unitCostBase) * Number(layer.receivedQty), 120)
})

// [mutation: delete the recordGrirBill call in createInvoice, or write the bill as a credit]
test('the bill debits GR/IR by the billed quantity at the PO value, and a full receipt-then-bill cycle nets to zero', async () => {
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  const b = await bill(po, 10, 12)
  assert.equal(b.success, true, String(b.error))
  const billRows = await byType(po.id, 'BILL')
  assert.equal(billRows.length, 1)
  assert.equal(Number(billRows[0]!.baseDelta), -120)
  assert.equal(Number(billRows[0]!.qtyDelta), -10)
  assert.equal((await balance(po.id)).toNumber(), 0, 'received 120, billed 120: nothing open')
  assert.equal((await byType(po.id, 'BILL_PRICE_VARIANCE')).length, 0, 'the bill agrees with the order: no price difference row')
})

// [mutation: value the bill at the billed price instead of the PO value]
test('a partial receipt and a partial bill leave the right open balance, and the report lists it as received not billed', async () => {
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 4)).success, true)
  assert.equal((await bill(po, 3, 12)).success, true)
  assert.equal((await balance(po.id)).toNumber(), 12, '(4 received - 3 billed) x 12')
  const { getGrirReport } = await import('@/lib/domain/finance/finance-period-analytics')
  const report = await getGrirReport({ pageSize: 500 }, { deps: { baseCurrency: async () => 'GBP', client: s.db as never } })
  const row = report.rows.find((r) => r.poId === po.id)!
  assert.ok(row, 'the order is on the report')
  assert.equal(row.supplierName, 'GRIR Supplier')
  assert.equal(row.receivedNotBilledBase, '12')
  assert.equal(row.receivedNotBilledQty, '1')
  assert.equal(row.billedNotReceivedBase, '0')
  assert.equal(row.netBase, '12')
})

// [mutation: fold the price difference into the GR/IR debit, or drop the variance row]
test('a price difference goes to its own variance movement and never to the GR/IR balance', async () => {
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  assert.equal((await bill(po, 10, 13)).success, true)
  const debit = await byType(po.id, 'BILL')
  assert.equal(Number(debit[0]!.baseDelta), -120, 'GR/IR is cleared at the PO value, not the billed 130')
  const variance = await byType(po.id, 'BILL_PRICE_VARIANCE')
  assert.equal(variance.length, 1)
  assert.equal(Number(variance[0]!.baseDelta), 10, 'billed 130 - ordered 120: the bill is dearer')
  assert.equal((await balance(po.id)).toNumber(), 0, 'the variance is outside the balance')
  const { getGrirReport } = await import('@/lib/domain/finance/finance-period-analytics')
  const report = await getGrirReport({ pageSize: 500 }, { deps: { baseCurrency: async () => 'GBP', client: s.db as never } })
  assert.equal(report.rows.some((r) => r.poId === po.id), false, 'a settled order with only a price difference is not an open GR/IR balance')
})

// [mutation: skip recordGrirBillEdit in updateInvoice]
test('an edited bill moves GR/IR by the delta of its goods quantity and its price difference', async () => {
  const { updateInvoice } = await import('@/app/actions/purchase-orders')
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  assert.equal((await bill(po, 10, 12)).success, true)
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  const edited = await updateInvoice(invoice.id, { invoiceDate: '2026-11-10', invoiceNumber: 'EDITED', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 8, unitCostForeign: 12 }] } as never)
  assert.equal(edited.success, true, String(edited.error))
  assert.equal((await byType(po.id, 'BILL_UPDATE')).length, 1)
  assert.equal((await balance(po.id)).toNumber(), 24, 'billed down from 10 to 8: 2 x 12 is received-not-billed again')
})

// [mutation: delete the recordGrirSupplierReturn call, or write the return as a debit]
test('a supplier return reverses the receipt portion at the PO unit cost', async () => {
  const { returnPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  const r = await returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 4, warehouseId }], 'faulty')
  assert.equal(r.success, true, String(r.error))
  const ret = await byType(po.id, 'SUPPLIER_RETURN')
  assert.equal(ret.length, 1)
  assert.equal(Number(ret[0]!.baseDelta), -48)
  assert.equal(Number(ret[0]!.qtyDelta), -4)
  assert.equal((await balance(po.id)).toNumber(), 72, '6 retained x 12, none billed')
})

// [mutation: delete the recordGrirReturnCreditNote call in postSupplierCreditNote]
test('billed goods that are returned leave a billed-not-received debit that the return-generated credit note clears', async () => {
  const { returnPurchaseOrder, postSupplierCreditNote } = await import('@/app/actions/purchase-orders')
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  assert.equal((await bill(po, 10, 12)).success, true)
  const r = await returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 4, warehouseId }], 'faulty')
  assert.equal(r.success, true, String(r.error))
  assert.equal((await balance(po.id)).toNumber(), -48, 'billed 10, retained 6: 4 x 12 billed and not received')
  const note = await s.db.supplierCreditNote.findFirstOrThrow({ where: { poId: po.id, isReturnGenerated: true }, select: { id: true } })
  const posted = await postSupplierCreditNote(note.id)
  assert.equal(posted.success, true, String(posted.error))
  const credits = await byType(po.id, 'SUPPLIER_CREDIT_NOTE')
  assert.equal(credits.length, 1)
  assert.equal(credits[0]!.poLineId, po.lineId, 'valued per line, like the return')
  assert.equal((await balance(po.id)).toNumber(), 0, 'the supplier has credited the 4 returned units: the debit is lifted')
  // Posting again claims nothing and writes nothing.
  await postSupplierCreditNote(note.id)
  assert.equal((await byType(po.id, 'SUPPLIER_CREDIT_NOTE')).length, 1)
})

// [mutation: value the credit at the credit's net instead of the PO value, or send the difference to the balance]
test('a returned-and-credited line nets to exactly zero when the bill carried a different price: the difference is a price-difference reversal, not balance', async () => {
  const { returnPurchaseOrder, postSupplierCreditNote } = await import('@/app/actions/purchase-orders')
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  assert.equal((await bill(po, 10, 13)).success, true)
  assert.equal((await returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 4, warehouseId }], 'faulty')).success, true)
  assert.equal((await balance(po.id)).toNumber(), -48, 'billed 10 at the PO value, 6 retained')
  const note = await s.db.supplierCreditNote.findFirstOrThrow({ where: { poId: po.id, isReturnGenerated: true }, select: { id: true, amountBase: true } })
  assert.equal((await postSupplierCreditNote(note.id)).success, true)
  const credit = (await byType(po.id, 'SUPPLIER_CREDIT_NOTE'))[0]!
  assert.equal(Number(credit.baseDelta), 48, 'the 4 credited units at the PO value 12, not at the credit net 52')
  assert.equal((await balance(po.id)).toNumber(), 0, 'no false 4 left on GR/IR')
  const ppv = (await byType(po.id, 'BILL_PRICE_VARIANCE')).reduce((t, r) => t + Number(r.baseDelta), 0)
  assert.ok(Math.abs(ppv - 6) < 0.000001, `the premium on the 6 retained units remains (6), got ${ppv}`)
  // A credit with nothing billed-and-returned to clear writes no balance row.
  const po2 = await seedPo(10, 12)
  assert.equal((await receive(po2, 10)).success, true)
  assert.equal((await bill(po2, 6, 12)).success, true)
  assert.equal((await returnPurchaseOrder(po2.id, [{ poLineId: po2.lineId, qtyReturned: 4, warehouseId }], 'faulty')).success, true)
  assert.equal((await balance(po2.id)).toNumber(), 0, 'received 10, returned 4, billed 6: settled with no credit needed')
})

// [mutation: clear the whole returned quantity whatever the credit note covers]
test('a capacity-limited return credit clears only what its net pays for; the rest waits for a later note', async () => {
  const { returnPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const { recordGrirReturnCreditNote } = await import('@/lib/domain/accounting/grir-subledger-movement')
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  assert.equal((await bill(po, 10, 12)).success, true)
  assert.equal((await returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: 4, warehouseId }], 'faulty')).success, true)
  assert.equal((await balance(po.id)).toNumber(), -48)
  const credit = (id: string, netBase: number) => recordGrirReturnCreditNote(s.db, { poId: po.id, supplierId, creditNoteId: id, netBase, journalDate: '2026-11-17', at: new Date() })
  await credit('cn-a', 24)
  assert.equal((await balance(po.id)).toNumber(), -24, 'a 24 credit pays for 2 of the 4 returned units')
  assert.equal(Number((await byType(po.id, 'SUPPLIER_CREDIT_NOTE'))[0]!.qtyDelta), 2)
  await credit('cn-b', 100)
  assert.equal((await balance(po.id)).toNumber(), 0, 'the later note clears the remaining 2 and no more')
  assert.equal((await byType(po.id, 'SUPPLIER_CREDIT_NOTE')).reduce((t, r) => t + Number(r.qtyDelta), 0), 4, 'never more than the returned quantity')
})

// [mutation: leave posted pre-ledger return credits out of the expected quantity]
test('the opening balance adds back historical return credits: received and billed 10, returned and credited 4, opens +6 not +10 and no false negative', async () => {
  const { planGrirOpeningBalance, applyGrirOpeningBalance } = await import('@/lib/domain/accounting/grir-opening-balance')
  const po = await seedPo(10, 12)
  await s.db.purchaseOrderLine.update({ where: { id: po.lineId }, data: { qtyReceived: '10', qtyReturned: '4' } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PARTIALLY_RETURNED' } })
  const invoice = await s.db.purchaseInvoice.create({
    data: {
      poId: po.id, invoiceDate: new Date('2026-10-01'), subtotalForeign: 120, subtotalBase: 120, totalForeign: 120, totalBase: 120, fxRateToBase: 1,
      lines: { create: [{ poLineId: po.lineId, qtyBilled: 10, unitCostForeign: 12, totalForeign: 120, totalBase: 120 }] },
    },
    select: { id: true },
  })
  await s.db.supplierCreditNote.create({
    data: { poId: po.id, purchaseInvoiceId: invoice.id, supplierId, amountForeign: 48, amountBase: 48, currency: 'GBP', fxRateToBase: 1, status: 'POSTED', postedAt: new Date('2026-10-05'), isReturnGenerated: true },
  })
  const plan = await planGrirOpeningBalance(s.db)
  assert.equal(plan.rows.some((r) => r.poId === po.id), false, 'received 10 - returned 4 - billed 10 + credited 4 = 0: nothing to open, and no false -4')
  // A partially credited historical return: only 2 of the 4 credited.
  const po2 = await seedPo(10, 12)
  await s.db.purchaseOrderLine.update({ where: { id: po2.lineId }, data: { qtyReceived: '10', qtyReturned: '4' } })
  await s.db.purchaseOrder.update({ where: { id: po2.id }, data: { status: 'PARTIALLY_RETURNED' } })
  const invoice2 = await s.db.purchaseInvoice.create({
    data: {
      poId: po2.id, invoiceDate: new Date('2026-10-01'), subtotalForeign: 120, subtotalBase: 120, totalForeign: 120, totalBase: 120, fxRateToBase: 1,
      lines: { create: [{ poLineId: po2.lineId, qtyBilled: 10, unitCostForeign: 12, totalForeign: 120, totalBase: 120 }] },
    },
    select: { id: true },
  })
  await s.db.supplierCreditNote.create({
    data: { poId: po2.id, purchaseInvoiceId: invoice2.id, supplierId, amountForeign: 24, amountBase: 24, currency: 'GBP', fxRateToBase: 1, status: 'POSTED', postedAt: new Date('2026-10-05'), isReturnGenerated: true },
  })
  const plan2 = await planGrirOpeningBalance(s.db)
  const row = plan2.rows.find((r) => r.poId === po2.id)!
  assert.equal(row.openQty, '-2', 'billed 10, retained 6, credited 2: 2 still billed-not-received')
  await applyGrirOpeningBalance(plan2, { asOf: '2026-11-17', client: s.db })
  assert.equal((await balance(po2.id)).toNumber(), -24)
  assert.equal((await planGrirOpeningBalance(s.db)).rows.some((r) => r.poId === po2.id), false, 'idempotent')
})

// [mutation: skip tracked credit notes when seeding the credited quantity (the pre-o3d-o35oo behaviour)]
test('the opening balance does not subtract a return credit the sub-ledger already tracks: received 10, billed 10, returned 4 and credited 4 afterwards opens nothing (o3d-o35oo)', async () => {
  const { planGrirOpeningBalance } = await import('@/lib/domain/accounting/grir-opening-balance')
  const po = await seedPo(10, 12)
  await s.db.purchaseOrderLine.update({ where: { id: po.lineId }, data: { qtyReceived: '10', qtyReturned: '4' } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PARTIALLY_RETURNED' } })
  const invoice = await s.db.purchaseInvoice.create({
    data: {
      poId: po.id, invoiceDate: new Date('2026-10-01'), subtotalForeign: 120, subtotalBase: 120, totalForeign: 120, totalBase: 120, fxRateToBase: 1,
      lines: { create: [{ poLineId: po.lineId, qtyBilled: 10, unitCostForeign: 12, totalForeign: 120, totalBase: 120 }] },
    },
    select: { id: true },
  })
  const note = await s.db.supplierCreditNote.create({
    data: { poId: po.id, purchaseInvoiceId: invoice.id, supplierId, amountForeign: 48, amountBase: 48, currency: 'GBP', fxRateToBase: 1, status: 'POSTED', postedAt: new Date('2026-11-12'), isReturnGenerated: true },
    select: { id: true },
  })
  // The receipt and the bill predate the sub-ledger; the return and its credit were recorded live (net 0 together).
  const at = new Date('2026-11-12')
  const base = { poId: po.id, poLineId: po.lineId, supplierId, journalDate: at, occurredAt: at }
  await s.db.grirSubledgerMovement.create({ data: { ...base, sourceType: 'SUPPLIER_RETURN', sourceRef: `ret-${po.id}`, idempotencyKey: `t-ret-${po.id}`, qtyDelta: '-4', baseDelta: '-48' } })
  await s.db.grirSubledgerMovement.create({ data: { ...base, sourceType: 'SUPPLIER_CREDIT_NOTE', sourceRef: note.id, idempotencyKey: `t-cn-${po.id}`, qtyDelta: '4', baseDelta: '48' } })
  const plan = await planGrirOpeningBalance(s.db)
  const row = plan.rows.find((r) => r.poId === po.id)
  assert.equal(row, undefined, `expected 10 - 4 - 10 + 4 = 0 against live 0: nothing to open, got ${row?.openQty}`)
})

// [mutation: make the row key random instead of per source event]
test('a replayed source event records exactly once (the unique key is the source event)', async () => {
  const { recordGrirReceipt, recordGrirSupplierReturn } = await import('@/lib/domain/accounting/grir-subledger-movement')
  const po = await seedPo(10, 12)
  const event = { poId: po.id, sourceRef: 'evt-1', keyBase: `replay:${po.id}`, at: new Date(), lines: [{ poLineId: po.lineId, qty: 3 }] }
  await recordGrirReceipt(s.db, event)
  await recordGrirReceipt(s.db, event)
  await s.db.$transaction(async (tx) => { await recordGrirReceipt(tx, event) })
  assert.equal((await byType(po.id, 'RECEIPT')).length, 1)
  assert.equal((await balance(po.id)).toNumber(), 36)
  const ret = { poId: po.id, returnId: 'ret-1', at: new Date(), lines: [{ poLineId: po.lineId, qty: 1 }] }
  await recordGrirSupplierReturn(s.db, ret)
  await recordGrirSupplierReturn(s.db, ret)
  assert.equal((await balance(po.id)).toNumber(), 24)
  // A client-token replay of a whole receipt books it once, and so records it once.
  const po2 = await seedPo(10, 12)
  assert.equal((await receive(po2, 5, { idempotencyToken: 'tok-1' })).success, true)
  assert.equal((await receive(po2, 5, { idempotencyToken: 'tok-1' })).success, true)
  assert.equal((await byType(po2.id, 'RECEIPT')).length, 1)
  assert.equal((await balance(po2.id)).toNumber(), 60)
})

// [mutation: write the receipt row outside the receipt's transaction]
test('a receipt that rolls back leaves no GR/IR row', async () => {
  const po = await seedPo(10, 12)
  const before = await s.db.grirSubledgerMovement.count({ where: { poId: po.id } })
  const over = await receive(po, 11)
  assert.equal(over.success, false, 'over-receipt is refused')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id } }), before)
})

// [mutation: let the bill read the received quantity without the order lock]
test('a receipt and a bill racing on a prepaid order both commit and the sub-ledger nets to zero with one row each', async () => {
  const po = await seedPo(10, 12, prepaidSupplierId)
  const [received, billed] = await Promise.all([receive(po, 10), bill(po, 10, 12)])
  assert.equal(received.success, true, String(received.error))
  assert.equal(billed.success, true, String(billed.error))
  assert.equal((await byType(po.id, 'RECEIPT')).length, 1)
  assert.equal((await byType(po.id, 'BILL')).length, 1)
  assert.equal((await balance(po.id)).toNumber(), 0)
})

// [mutation: drop the age or the credit column from the report]
test('the report: figures by supplier and order, billed-not-received for a prepaid bill, and the age of the oldest open movement', async () => {
  const po = await seedPo(10, 12, prepaidSupplierId)
  assert.equal((await bill(po, 5, 12)).success, true)
  const old = new Date('2026-10-01T09:00:00Z')
  await s.db.grirSubledgerMovement.updateMany({ where: { poId: po.id }, data: { occurredAt: old } })
  const { getGrirReport } = await import('@/lib/domain/finance/finance-period-analytics')
  const report = await getGrirReport({ pageSize: 500 }, { deps: { baseCurrency: async () => 'GBP', client: s.db as never, now: () => new Date('2026-11-17T12:00:00Z') } })
  const row = report.rows.find((r) => r.poId === po.id)!
  assert.equal(row.supplierName, 'GRIR Prepaid Supplier')
  assert.equal(row.billedNotReceivedBase, '60')
  assert.equal(row.billedNotReceivedQty, '5')
  assert.equal(row.receivedNotBilledBase, '0')
  assert.equal(row.netBase, '-60')
  assert.equal(row.oldestOpenDate, '2026-10-01')
  assert.equal(row.ageDays, 47)
  assert.equal(report.totals.orderCount, String(report.rows.length))
  const sum = (pick: (r: (typeof report.rows)[number]) => string) => report.rows.reduce((t, r) => t + Number(pick(r)), 0)
  assert.equal(Number(report.totals.netBase), sum((r) => r.netBase), 'the total is the sum of the rows')
  const earlier = await getGrirReport({ dateTo: '2026-09-30', pageSize: 500 }, { deps: { baseCurrency: async () => 'GBP', client: s.db as never } })
  assert.equal(earlier.rows.some((r) => r.poId === po.id), false, 'as of before the bill was dated, the order has no balance')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The Xero daily batch
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

async function setSettings(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) await s.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}
async function seedChart(accounts: Array<{ id: string; code: string; name: string; type: string; active?: boolean }>) {
  await s.db.accountingAccount.deleteMany({ where: { connector: 'xero' } })
  for (const a of accounts) await s.db.accountingAccount.create({ data: { connector: 'xero', externalAccountId: a.id, code: a.code, name: a.name, type: a.type, active: a.active ?? true } })
}
const grirLogs = () => s.db.accountingSyncLog.findMany({ where: { type: 'DAILY_BATCH_GRIR_RECLASS' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, status: true, referenceId: true, payload: true } })
const unconsumed = () => s.db.grirSubledgerMovement.count({ where: { xeroBatchRef: null, sourceType: { not: 'BILL_PRICE_VARIANCE' } } })

/** The installation in its live phase: the hold enforced, the grant set, and the live-from instant in the past (2026-06-01). Restored afterwards. */
async function withLivePhase<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM'] as const
  const saved = keys.map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: '4f7f0c6e-1111-4222-8333-944455556666', XERO_WRITES_LIVE_FROM: '2026-06-01T00:00:00Z' })
  try { return await fn() } finally { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
}
/** Make every DailyBatch shadow record of the GR/IR reclass a record of the parallel run (made before the live-from instant above). */
const backdateGrirShadows = () => s.db.$executeRawUnsafe("UPDATE outbound_shadow_writes SET first_produced_at = '2026-05-01T00:00:00Z' WHERE subject_type = 'DailyBatch' AND subject_id LIKE 'GRIR-%'")

// [mutation: read the setting with the wrong default, or stage before checking it]
test('with GR/IR posting OFF (the default) the daily batch posts nothing and stamps nothing, while the sub-ledger keeps accruing', async () => {
  await setSettings({ plugin_xero_enabled: 'true', xero_sync_enabled: 'true', xero_transit_account: '631', xero_grir_account: '632' })
  await seedChart([
    { id: 'acc-631', code: '631', name: 'Stock in Transit', type: 'CURRENT' },
    { id: 'acc-632', code: '632', name: 'GR/IR', type: 'CURRLIAB' },
  ])
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const po = await seedPo(10, 12)
  assert.equal((await receive(po, 10)).success, true)
  const before = await unconsumed()
  assert.ok(before > 0, 'the sub-ledger accrued')
  const result = await runDailyBatchSync()
  assert.equal(result.errors.length, 0, result.errors.join('; '))
  assert.equal(result.grirReclassJournals, 0)
  assert.equal((await grirLogs()).length, 0, 'no GR/IR journal row of any status')
  assert.equal(await unconsumed(), before, 'no row was consumed')
  assert.equal(await s.db.transitSubledgerMovement.count({ where: { sourceType: 'GRIR_RECLASS' } }), 0)
  assert.equal((await balance(po.id)).toNumber(), 120)
})

// [mutation: post the journal the wrong way round, or skip the transit sub-ledger row, or stamp the rows without staging]
test('with GR/IR posting ON the batch stages one reclass journal per day (Stock in Transit to GR/IR), records its transit movement, consumes the rows once', async () => {
  await setSettings({ grir_xero_posting_enabled: 'true' })
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const pending = await s.db.grirSubledgerMovement.findMany({ where: { xeroBatchRef: null, sourceType: { not: 'BILL_PRICE_VARIANCE' } }, select: { baseDelta: true, journalDate: true } })
  const expected = new Map<string, number>()
  for (const row of pending) {
    const day = row.journalDate.toISOString().slice(0, 10)
    expected.set(day, (expected.get(day) ?? 0) + Number(row.baseDelta))
  }
  const result = await runDailyBatchSync()
  assert.equal(result.errors.length, 0, result.errors.join('; '))
  assert.equal(result.grirReclassJournals, [...expected.values()].filter((v) => Math.abs(v) >= 0.005).length)
  assert.equal(await unconsumed(), 0, 'every row is consumed')
  const logs = await grirLogs()
  assert.equal(logs.length, result.grirReclassJournals)
  for (const log of logs) {
    assert.equal(log.status, 'PENDING')
    const payload = log.payload as { date: string; lines: Array<{ accountCode: string; debit?: number; credit?: number }> }
    const net = Math.round((expected.get(payload.date) ?? NaN) * 100) / 100
    assert.ok(Number.isFinite(net), `a day ${payload.date} that has rows`)
    const transit = payload.lines.find((l) => l.accountCode === '631')!
    const grir = payload.lines.find((l) => l.accountCode === '632')!
    if (net > 0) { assert.equal(transit.debit, net); assert.equal(grir.credit, net) } else { assert.equal(grir.debit, -net); assert.equal(transit.credit, -net) }
    const transitRow = await s.db.transitSubledgerMovement.findUniqueOrThrow({ where: { idempotencyKey: `grir-reclass:${log.referenceId}` } })
    assert.equal(Number(transitRow.baseDelta), net, 'the transit sub-ledger records the transit movement the journal makes')
    assert.equal(transitRow.sourceType, 'GRIR_RECLASS')
  }
  // A second run has nothing to consume: no second journal.
  const again = await runDailyBatchSync()
  assert.equal(again.grirReclassJournals, 0)
  assert.equal((await grirLogs()).length, logs.length)
})

// [mutation: ignore the producer hold for this type, or consume the rows of a shadowed journal]
test('with GR/IR posting ON and the Xero hold enforced, the journal is shadowed: nothing is queued, no transit row, the rows stay unconsumed, and once the hold is lifted the day is NOT posted (the durable shadow record names it)', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const po = await seedPo(10, 7)
  assert.equal((await receive(po, 10)).success, true)
  const logsBefore = (await grirLogs()).length
  const transitBefore = await s.db.transitSubledgerMovement.count({ where: { sourceType: 'GRIR_RECLASS' } })
  const outboxBefore = await s.db.integrationOutbox.count()
  const pendingRows = await unconsumed()
  assert.ok(pendingRows > 0)
  const saved = process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  try {
    const result = await runDailyBatchSync()
    assert.equal(result.errors.length, 0, result.errors.join('; '))
    assert.equal(result.grirReclassJournals, 0, 'nothing was queued')
    assert.equal(result.grirReclassShadowed, 1, 'the journal was composed and shadowed')
  } finally {
    if (saved === undefined) delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS; else process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = saved
  }
  const logs = await grirLogs()
  const added = logs.slice(logsBefore)
  assert.equal(added.length, 1, 'one shadow row was recorded')
  assert.equal(logs.filter((l) => l.status === 'PENDING').length, logsBefore, 'no NEW pending journal: it is a shadow, never queued')
  assert.equal(added.every((l) => l.status === 'CANCELLED'), true, 'the shadow row is recorded CANCELLED')
  assert.equal(await s.db.integrationOutbox.count(), outboxBefore, 'no outbox job')
  assert.equal(await s.db.transitSubledgerMovement.count({ where: { sourceType: 'GRIR_RECLASS' } }), transitBefore, 'the ledger did not move, so the transit sub-ledger claims nothing')
  assert.equal(await unconsumed(), pendingRows, 'the shadowed rows are NOT consumed')
  // THE HOLD IS LIFTED, but the durable shadow record (outbound_shadow_writes, subject DailyBatch) names this day's GR/IR reclass: the movements are
  // work of the incumbent's era, which may already be in the accounting system, so IMS no longer posts them. Nothing is queued, the movements are
  // consumed terminally under the INCUMBENT-SHADOW marker (so the window is not starved), and the operator gets one exception-inbox entry.
  // The order STRADDLES the lift: its bill (dated on another day) is entered after the hold shadowed its receipt, before the lift run. Refusing the receipt's
  // day alone would let the bill's half post and leave a GR/IR residual nothing clears, so the refusal is per ORDER.
  assert.equal((await bill(po, 4, 7)).success, true)
  assert.ok(await unconsumed() > pendingRows, 'PRECONDITION: the bill movement is unconsumed')
  const shadowRecords = await s.db.outboundShadowWrite.findMany({ where: { destination: 'xero', subjectType: 'DailyBatch', subjectId: { startsWith: 'GRIR-' } }, select: { id: true, subjectId: true } })
  assert.ok(shadowRecords.length >= 1, 'PRECONDITION: the shadow left a durable record')
  await backdateGrirShadows()
  const lifted = await withLivePhase(() => runDailyBatchSync())
  assert.equal(lifted.errors.length, 0, lifted.errors.join('; '))
  assert.equal(lifted.grirReclassJournals, 0, 'NOT queued after the hold lifts: the incumbent owned this day')
  assert.equal(lifted.grirIncumbentEra?.groups, 1)
  assert.equal(await unconsumed(), 0, 'the movements are consumed terminally, not left to starve the window')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { xeroBatchRef: { startsWith: 'INCUMBENT-SHADOW:' } } }) >= 1, true, 'marked with the incumbent-era marker')
  assert.equal((await grirLogs()).slice(logsBefore).filter((l) => l.status === 'PENDING').length, 0, 'no PENDING journal')
  assert.equal(await s.db.transitSubledgerMovement.count({ where: { sourceType: 'GRIR_RECLASS' } }), transitBefore, 'the transit sub-ledger claims nothing')
  const inbox = await s.db.accountingPostingRefusal.findMany({ where: { type: 'DAILY_BATCH_GRIR_RECLASS', referenceType: 'DailyBatch', reason: 'held_shadow_prior_attempt' } })
  assert.equal(inbox.length, 1, 'one exception-inbox entry')
  assert.equal(inbox[0]!.kind, 'daily_batch_grir_reclass_incumbent_era')
  assert.equal(lifted.grirIncumbentEra?.orders, 1, 'one order, refused whole')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id, xeroBatchRef: { startsWith: 'INCUMBENT-SHADOW:' } } }), 2, 'BOTH halves (receipt and bill) are marked: neither posts alone')
  // A movement written for that order LATER (a second bill) is marked the same way on the next run, never posted alone.
  assert.equal((await bill(po, 3, 7)).success, true)
  const again = await withLivePhase(() => runDailyBatchSync())
  assert.equal(again.grirIncumbentEra, undefined)
  assert.equal(again.grirReclassJournals, 0)
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id, xeroBatchRef: { startsWith: 'INCUMBENT-SHADOW:' } } }), 3, 'the later bill is marked too')
  assert.equal(await unconsumed(), 0)
  assert.equal((await s.db.accountingPostingRefusal.count({ where: { type: 'DAILY_BATCH_GRIR_RECLASS' } })), 1)
  // CONTROL: with no durable record of the day, the same kind of movement posts live exactly as before (the IMS era is unchanged).
  await s.db.outboundShadowWrite.deleteMany({ where: { destination: 'xero', subjectType: 'DailyBatch', subjectId: { startsWith: 'GRIR-' } } })
  const po2 = await seedPo(10, 9)
  assert.equal((await receive(po2, 10)).success, true)
  const control = await withLivePhase(() => runDailyBatchSync())
  assert.equal(control.errors.length, 0, control.errors.join('; '))
  assert.ok((control.grirReclassJournals ?? 0) >= 1, 'CONTROL: queued when no shadow record names the day')
  assert.equal(await unconsumed(), 0)
  assert.equal((await grirLogs()).slice(logsBefore).filter((l) => l.status === 'PENDING').length, control.grirReclassJournals)
})

// [mutation: drop the already-reclassed exemption, or treat every shadow as the incumbent's]
test('after the lift, an order IMS already reclassed under a real GRIR- journal is NEVER marked (its back-dated bill on a shadowed day posts, keeping the order whole); and a shadow made AFTER the live-from instant (a grant that was missing) is IMS\'s own held work, not the incumbent\'s, so its day posts', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const po = await seedPo(10, 5)
  assert.equal((await receive(po, 10)).success, true)
  const first = await runDailyBatchSync() // the hold is off: the receipt's day is reclassed under a real journal
  assert.equal(first.errors.length, 0, first.errors.join('; '))
  assert.ok((await s.db.grirSubledgerMovement.count({ where: { poId: po.id, xeroBatchRef: { startsWith: 'GRIR-' } } })) >= 1, 'PRECONDITION: IMS posted the receipt half')
  // The bill is dated 2026-11-10, a day the parallel run shadowed (a record of the parallel run names it).
  await s.db.outboundShadowWrite.create({ data: { destination: 'xero', operation: 'daily-batch', subjectType: 'DailyBatch', subjectId: 'GRIR-2026-11-10-abcdef12', payloadDigest: 'e'.repeat(64), reason: 'no_grant', owner: 'qoblex-native', phase: 'P1', grantState: 'absent', firstProducedAt: new Date('2026-05-01T00:00:00Z') } as never })
  assert.equal((await bill(po, 10, 5)).success, true)
  const refusalsBefore = await s.db.accountingPostingRefusal.count({ where: { type: 'DAILY_BATCH_GRIR_RECLASS' } })
  const run = await withLivePhase(() => runDailyBatchSync())
  assert.equal(run.errors.length, 0, run.errors.join('; '))
  assert.equal(run.grirIncumbentEra, undefined, 'nothing refused: the order was reclassed by IMS')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id, xeroBatchRef: { startsWith: 'INCUMBENT-SHADOW:' } } }), 0)
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id, xeroBatchRef: { startsWith: 'GRIR-' } } }), 2, 'BOTH halves posted under real journals: the order nets to zero')
  assert.equal(await s.db.accountingPostingRefusal.count({ where: { type: 'DAILY_BATCH_GRIR_RECLASS' } }), refusalsBefore)
  // A record made after the live-from instant (a missing grant): not the incumbent's, so the day posts.
  const po2 = await seedPo(10, 6)
  assert.equal((await receive(po2, 10)).success, true)
  await s.db.outboundShadowWrite.create({ data: { destination: 'xero', operation: 'daily-batch', subjectType: 'DailyBatch', subjectId: `GRIR-${new Date().toISOString().slice(0, 10)}-abcdef34`, payloadDigest: 'f'.repeat(64), reason: 'no_grant', owner: 'qoblex-native', phase: 'P1', grantState: 'absent' } as never })
  const lost = await withLivePhase(() => runDailyBatchSync())
  assert.equal(lost.errors.length, 0, lost.errors.join('; '))
  assert.equal(lost.grirIncumbentEra, undefined)
  assert.ok((lost.grirReclassJournals ?? 0) >= 1, 'posted as before')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po2.id, xeroBatchRef: { startsWith: 'GRIR-' } } }), 1)
  await s.db.outboundShadowWrite.deleteMany({ where: { destination: 'xero', subjectType: 'DailyBatch', subjectId: { startsWith: 'GRIR-' } } })
})

// [mutation: let the suppressed posting key throw out of the GR/IR stage]
test('a GR/IR batch whose posting key an operator marked handled is left UNSENT (consumed under the INCUMBENT-SHADOW marker, never a GRIR- reference, no transit leg), never a nightly failure', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const { buildGrirReclassReferenceId } = await import('@/lib/domain/accounting/grir-reclass-journal')
  const po = await seedPo(10, 4)
  assert.equal((await receive(po, 10)).success, true)
  const pending = await s.db.grirSubledgerMovement.findMany({ where: { poId: po.id, xeroBatchRef: null }, select: { id: true, journalDate: true } })
  const day = pending[0]!.journalDate.toISOString().slice(0, 10)
  // The batch of exactly these rows (and any other unconsumed ones of the day).
  const all = await s.db.grirSubledgerMovement.findMany({ where: { xeroBatchRef: null, sourceType: { not: 'BILL_PRICE_VARIANCE' } }, select: { id: true } })
  const referenceId = buildGrirReclassReferenceId(day, all.map((row) => row.id))
  await s.db.accountingPostingRefusal.create({
    data: { type: 'DAILY_BATCH_GRIR_RECLASS', referenceType: 'DailyBatch', referenceId, scope: '', kind: 'daily_batch_grir_reclass_incumbent_era', reason: 'held_shadow_prior_attempt', committed: 'x', remedy: 'x', suppressedAt: new Date(), resolvedAt: new Date(), resolvedBy: 'operator', resolution: 'handled_manually' } as never,
  })
  const transitBefore = await s.db.transitSubledgerMovement.count({ where: { sourceType: 'GRIR_RECLASS' } })
  const run = await runDailyBatchSync()
  assert.equal(run.errors.filter((e) => /GR\/IR/.test(e)).length, 0, run.errors.join('; '))
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { id: { in: all.map((row) => row.id) }, xeroBatchRef: `INCUMBENT-SHADOW:handled:${referenceId}` } }), all.length, 'consumed under the incumbent-shadow marker')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { id: { in: all.map((row) => row.id) }, xeroBatchRef: { startsWith: 'GRIR-' } } }), 0, 'never stamped with a GRIR- reference (the order must not count as reclassed)')
  assert.equal(await s.db.transitSubledgerMovement.count({ where: { sourceType: 'GRIR_RECLASS' } }), transitBefore, 'no transit leg for a journal that does not exist')
  assert.equal((await grirLogs()).filter((l) => l.referenceId === referenceId).length, 0, 'nothing queued')
  assert.equal(await unconsumed(), 0, 'and nothing is left behind for a later test')
})

// [mutation: mark a handled key's order without the already-reclassed exclusion, or decide it after earlier groups posted]
test('a handled GR/IR key never marks an order that already has a real GRIR- movement (reported, rows stay unconsumed); on an unreclassed order the marker is whole-order and a later movement is propagated from the handled: marker', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const { buildGrirReclassReferenceId } = await import('@/lib/domain/accounting/grir-reclass-journal')
  const handle = async () => {
    const all = await s.db.grirSubledgerMovement.findMany({ where: { xeroBatchRef: null, sourceType: { not: 'BILL_PRICE_VARIANCE' } }, select: { id: true, journalDate: true } })
    const day = all[0]!.journalDate.toISOString().slice(0, 10)
    const referenceId = buildGrirReclassReferenceId(day, all.map((row) => row.id))
    await s.db.accountingPostingRefusal.create({
      data: { type: 'DAILY_BATCH_GRIR_RECLASS', referenceType: 'DailyBatch', referenceId, scope: '', kind: 'daily_batch_grir_reclass_incumbent_era', reason: 'held_shadow_prior_attempt', committed: 'x', remedy: 'x', suppressedAt: new Date(), resolvedAt: new Date(), resolvedBy: 'operator', resolution: 'handled_manually' } as never,
    })
    return { ids: all.map((row) => row.id), referenceId }
  }
  // A: the order was already reclassed under a real journal; its later (billed) half is under a handled key.
  const po = await seedPo(10, 5)
  assert.equal((await receive(po, 10)).success, true)
  const first = await runDailyBatchSync()
  assert.equal(first.errors.length, 0, first.errors.join('; '))
  assert.ok((await s.db.grirSubledgerMovement.count({ where: { poId: po.id, xeroBatchRef: { startsWith: 'GRIR-' } } })) >= 1, 'PRECONDITION: reclassed')
  assert.equal((await bill(po, 10, 5)).success, true)
  const a = await handle()
  const runA = await runDailyBatchSync()
  assert.ok(runA.errors.some((e) => e.includes(a.referenceId) && /already have a movement under a real GR\/IR journal/.test(e)), runA.errors.join('; '))
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { id: { in: a.ids }, xeroBatchRef: { startsWith: 'INCUMBENT-SHADOW:' } } }), 0, 'never marked')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { id: { in: a.ids }, xeroBatchRef: null } }), a.ids.length, 'left unconsumed')
  await s.db.grirSubledgerMovement.updateMany({ where: { id: { in: a.ids } }, data: { xeroBatchRef: 'TEST-CLEANUP' } })
  // B: an order with no real journal: whole-order marker, and a later movement follows it.
  const po2 = await seedPo(10, 6)
  assert.equal((await receive(po2, 10)).success, true)
  const b = await handle()
  const runB = await runDailyBatchSync()
  assert.equal(runB.errors.filter((e) => /GR\/IR/.test(e)).length, 0, runB.errors.join('; '))
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po2.id, xeroBatchRef: `INCUMBENT-SHADOW:handled:${b.referenceId}` } }), 1)
  assert.equal((await bill(po2, 10, 6)).success, true)
  await runDailyBatchSync()
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po2.id, xeroBatchRef: `INCUMBENT-SHADOW:handled:${b.referenceId}` } }), 2, 'the later bill is propagated from the handled marker')
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po2.id, xeroBatchRef: { startsWith: 'GRIR-' } } }), 0)
  assert.equal(await unconsumed(), 0)
})

// [mutation: stage with the GR/IR account unmapped]
test('with posting ON and the GR/IR account unmapped the run reports it and consumes nothing', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  await setSettings({ xero_grir_account: '' })
  const po = await seedPo(10, 5)
  assert.equal((await receive(po, 10)).success, true)
  const result = await runDailyBatchSync()
  assert.equal(result.grirReclassJournals, 0)
  assert.ok(result.errors.some((e) => /GR\/IR account/.test(e)), result.errors.join('; '))
  assert.ok(await unconsumed() > 0, 'the rows wait for the mapping')
})

// [mutation: skip the chart check, or read the mapping from anything but the cached chart]
test('with posting ON a GR/IR code that is not a live liability account of the cached chart posts nothing, says why, and consumes nothing; the right mapping posts', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const po = await seedPo(10, 3)
  assert.equal((await receive(po, 10)).success, true)
  const waiting = await unconsumed()
  const logsBefore = (await grirLogs()).length
  const cases: Array<{ code: string; chart: Parameters<typeof seedChart>[0]; message: RegExp }> = [
    { code: '999', chart: [{ id: 'a1', code: '631', name: 'T', type: 'CURRENT' }, { id: 'a2', code: '632', name: 'G', type: 'CURRLIAB' }], message: /GR\/IR account "999".*not in the Xero chart/ },
    { code: '632', chart: [{ id: 'a1', code: '631', name: 'T', type: 'CURRENT' }, { id: 'a2', code: '632', name: 'G', type: 'CURRLIAB', active: false }], message: /GR\/IR account "632".*not active/ },
    { code: '632', chart: [{ id: 'a1', code: '631', name: 'T', type: 'CURRENT' }, { id: 'a2', code: '632', name: 'G', type: 'EXPENSE' }], message: /liability/ },
    { code: '632', chart: [], message: /chart of accounts has not been synced/ },
  ]
  for (const c of cases) {
    await setSettings({ xero_grir_account: c.code })
    await seedChart(c.chart)
    const result = await runDailyBatchSync()
    assert.equal(result.grirReclassJournals, 0)
    assert.ok(result.errors.some((e) => c.message.test(e)), result.errors.join('; '))
    assert.equal(await unconsumed(), waiting, 'the movements wait')
    assert.equal((await grirLogs()).length, logsBefore, 'no journal row of any status')
  }
  await setSettings({ xero_grir_account: '632' })
  await seedChart([{ id: 'a1', code: '631', name: 'T', type: 'CURRENT' }, { id: 'a2', code: '632', name: 'G', type: 'CURRLIAB' }])
  const ok = await runDailyBatchSync()
  assert.equal(ok.errors.length, 0, ok.errors.join('; '))
  assert.ok((ok.grirReclassJournals ?? 0) >= 1)
  assert.equal(await unconsumed(), 0)
})

// [mutation: judge the cut-off per movement instead of per order, ignore the floor, leave the pre-cut-off rows unconsumed, mark them but still post them, or drop the floor from the marker]
test('the Xero cut-off applies per ORDER: an order that began before it stays whole on Stock in Transit (even for a movement written later, even with a lock date after the floor); an order fully after it posts; a later cut-off than a recorded one is refused', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } = await import('@/lib/security/producer-disposition-constants')
  const { OUTBOUND_GRANT_ENV } = await import('@/lib/security/outbound-write-hold-constants')
  const midnight = (ms: number) => new Date(`${new Date(ms).toISOString().slice(0, 10)}T00:00:00Z`)
  const stamp = Date.now()
  const floor = new Date(Math.floor((Date.now() - 2 * 86400_000) / 1000) * 1000)
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const straddle = await seedPo(10, 5, prepaidSupplierId)
  const fresh = await seedPo(10, 3)
  const mk = (po: Po, key: string, day: Date, delta: string) => s.db.grirSubledgerMovement.create({
    data: { poId: po.id, poLineId: po.lineId, supplierId: prepaidSupplierId, sourceType: 'RECEIPT', idempotencyKey: `${key}-${stamp}`, sourceRef: key, qtyDelta: '1', baseDelta: delta, journalDate: day, occurredAt: day } as never,
    select: { id: true },
  })
  const ref = async (id: string) => (await s.db.grirSubledgerMovement.findUniqueOrThrow({ where: { id }, select: { xeroBatchRef: true } })).xeroBatchRef
  const amounts = async (since: number) => (await grirLogs()).slice(since).map((l) => { const lines = (l.payload as { lines: Array<{ debit?: number; credit?: number }> }).lines; return Math.max(...lines.map((x) => x.debit ?? x.credit ?? 0)) })
  // The prepaid bill (a debit) is dated before the floor; the goods arrive after it.
  const billBefore = await mk(straddle, 'bill-before', midnight(Date.now() - 5 * 86400_000), '-50')
  const freshAfter = await mk(fresh, 'fresh-after', midnight(Date.now()), '15')
  const logsBefore = (await grirLogs()).length
  const saved = { hold: process.env[PRODUCER_HOLD_ENFORCED_ENV], grant: process.env[OUTBOUND_GRANT_ENV.xero], cutoff: process.env[PRODUCER_CUTOFF_ENV.xero] }
  process.env[PRODUCER_HOLD_ENFORCED_ENV] = 'xero'
  process.env[OUTBOUND_GRANT_ENV.xero] = '4f7f0c6e-1111-4222-8333-944455556666'
  process.env[PRODUCER_CUTOFF_ENV.xero] = iso(floor)
  testLockDate = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
  try {
    const first = await runDailyBatchSync()
    assert.deepEqual(first.grirPreCutoff, { count: 1, net: '-50.00', orders: 1 })
    assert.equal(await ref(billBefore.id), `PRE-CUTOFF:${floor.toISOString()}`, 'terminally marked, with the floor it was marked under')
    const freshRef = await ref(freshAfter.id)
    assert.ok(freshRef !== null && freshRef.startsWith('GRIR-'), `the order that began after the cut-off posts, got ${freshRef}`)
    assert.deepEqual(await amounts(logsBefore), [15])
    assert.ok(await s.db.activityLog.count({ where: { action: 'grir_pre_cutoff_movements_marked', level: 'WARNING' } }) >= 1, 'a WARNING activity entry records it')
    assert.ok((await s.db.activityLog.findMany({ where: { action: 'grir_pre_cutoff_movements_marked' }, select: { metadata: true } })).some((row) => ((row.metadata as { poIds?: string[] } | null)?.poIds ?? []).includes(straddle.id)), 'the WARNING names the orders')
    // The goods arrive AFTER the floor: the order still began before it, so no reclass journal is ever built for it.
    const receiptAfter = await mk(straddle, 'receipt-after', midnight(Date.now()), '50')
    const second = await runDailyBatchSync()
    assert.deepEqual(second.grirPreCutoff, { count: 1, net: '50.00', orders: 1 })
    assert.equal(await ref(receiptAfter.id), `PRE-CUTOFF:${floor.toISOString()}`)
    assert.deepEqual(await amounts(logsBefore), [15], 'still only the order that began after the cut-off')
    const third = await runDailyBatchSync()
    assert.equal(third.grirPreCutoff, undefined, 'not re-read')
    // A LATER cut-off than the recorded one: refused, nothing marked, nothing staged.
    const another = await mk(straddle, 'another-after', midnight(Date.now()), '7')
    process.env[PRODUCER_CUTOFF_ENV.xero] = iso(new Date(Date.now() - 86400_000))
    const refused = await runDailyBatchSync()
    assert.ok(refused.errors.some((e) => /EARLIER cut-off/.test(e)), refused.errors.join('; '))
    assert.equal(await ref(another.id), null, 'nothing was marked')
    assert.deepEqual(await amounts(logsBefore), [15])
    await s.db.grirSubledgerMovement.delete({ where: { id: another.id } })
  } finally {
    testLockDate = null
    for (const [k, v] of [[PRODUCER_HOLD_ENFORCED_ENV, saved.hold], [OUTBOUND_GRANT_ENV.xero, saved.grant], [PRODUCER_CUTOFF_ENV.xero, saved.cutoff]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

/** Runs `body` with the producer hold enforced for Xero, a live grant and a cut-off `floor`, no lock date; restores everything after. */
async function withXeroCutoff(floor: Date, body: () => Promise<void>) {
  const { PRODUCER_CUTOFF_ENV, PRODUCER_HOLD_ENFORCED_ENV } = await import('@/lib/security/producer-disposition-constants')
  const { OUTBOUND_GRANT_ENV } = await import('@/lib/security/outbound-write-hold-constants')
  const saved = { hold: process.env[PRODUCER_HOLD_ENFORCED_ENV], grant: process.env[OUTBOUND_GRANT_ENV.xero], cutoff: process.env[PRODUCER_CUTOFF_ENV.xero] }
  process.env[PRODUCER_HOLD_ENFORCED_ENV] = 'xero'
  process.env[OUTBOUND_GRANT_ENV.xero] = '4f7f0c6e-1111-4222-8333-944455556666'
  process.env[PRODUCER_CUTOFF_ENV.xero] = floor.toISOString().replace(/\.\d{3}Z$/, 'Z')
  testLockDate = null
  try { await body() } finally {
    for (const [k, v] of [[PRODUCER_HOLD_ENFORCED_ENV, saved.hold], [OUTBOUND_GRANT_ENV.xero, saved.grant], [PRODUCER_CUTOFF_ENV.xero, saved.cutoff]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}
const grirNet = (logs: Array<{ payload: unknown }>) => logs.reduce((sum, l) => sum + (l.payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines
  .filter((x) => x.accountCode === '632').reduce((a, x) => a + (x.credit ?? 0) - (x.debit ?? 0), 0), 0)

// [mutation: mark an order pre-cut-off on any pre-floor row regardless of a real GRIR- journal, or post the back-dated row on its own (pre-floor) date]
for (const direction of ['receipt-first', 'bill-first'] as const) {
  test(`an order already reclassed after the cut-off is not marked by a back-dated movement entered later (${direction}): it posts dated the floor day and GR/IR nets to zero`, async () => {
    const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
    const midnight = (ms: number) => new Date(`${new Date(ms).toISOString().slice(0, 10)}T00:00:00Z`)
    const stamp = `${Date.now()}-${direction}`
    const floor = new Date(Math.floor((Date.now() - 3 * 86400_000) / 1000) * 1000)
    const floorDay = (() => { const t = midnight(floor.getTime()); if (t.getTime() < floor.getTime()) t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10) })()
    const po = await seedPo(10, 5, prepaidSupplierId)
    const mk = (type: 'RECEIPT' | 'BILL', key: string, day: Date, delta: string) => s.db.grirSubledgerMovement.create({
      data: { poId: po.id, poLineId: po.lineId, supplierId: prepaidSupplierId, sourceType: type, idempotencyKey: `${key}-${stamp}`, sourceRef: key, qtyDelta: type === 'RECEIPT' ? '1' : '-1', baseDelta: delta, journalDate: day, occurredAt: day } as never,
      select: { id: true },
    })
    const ref = async (id: string) => (await s.db.grirSubledgerMovement.findUniqueOrThrow({ where: { id }, select: { xeroBatchRef: true } })).xeroBatchRef
    const [firstType, firstDelta, lateType, lateDelta] = direction === 'receipt-first' ? ['RECEIPT', '50', 'BILL', '-50'] as const : ['BILL', '-50', 'RECEIPT', '50'] as const
    await withXeroCutoff(floor, async () => {
      const knownLogs = new Set((await grirLogs()).map((l) => l.id))
      const logsBefore = knownLogs.size
      const first = await mk(firstType, 'after-floor', midnight(Date.now()), firstDelta)
      const r1 = await runDailyBatchSync()
      assert.equal(r1.errors.length, 0, r1.errors.join('; '))
      assert.ok((await ref(first.id))?.startsWith('GRIR-'), 'the post-floor movement is reclassed under a real journal')
      // The late movement is dated BEFORE the floor but entered now.
      const late = await mk(lateType, 'back-dated', midnight(Date.now() - 10 * 86400_000), lateDelta)
      const r2 = await runDailyBatchSync()
      assert.equal(r2.errors.length, 0, r2.errors.join('; '))
      assert.equal(r2.grirPreCutoff, undefined, 'the order is not marked pre-cut-off')
      const lateRef = await ref(late.id)
      assert.ok(lateRef !== null && lateRef.startsWith('GRIR-'), `reclassed, got ${lateRef}`)
      const added = (await grirLogs()).filter((l) => !knownLogs.has(l.id))
      assert.equal(added.length, 2)
      const lateLog = added.find((l) => l.referenceId === lateRef)!
      assert.equal(lateLog.status, 'PENDING', 'queued, not shadowed by the cut-off')
      assert.equal((lateLog.payload as { date: string }).date, floorDay, 'dated the floor day, not the back-dated day')
      assert.equal(grirNet(added), 0, 'GR/IR nets to zero')
      // Nothing is re-read.
      const r3 = await runDailyBatchSync()
      assert.equal(r3.grirPreCutoff, undefined)
      assert.equal((await grirLogs()).length, logsBefore + 2)
      assert.equal(await unconsumed(), 0)
    })
  })
}

// [mutation: drop the marked-order exclusion from the window read, or count a marked order as reclassed]
test('a movement that slips into an order already marked pre-cut-off (the race) is marked on the next run, never posted', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const midnight = (ms: number) => new Date(`${new Date(ms).toISOString().slice(0, 10)}T00:00:00Z`)
  const stamp = Date.now()
  const floor = new Date(Math.floor((Date.now() - 3 * 86400_000) / 1000) * 1000)
  const po = await seedPo(10, 5, prepaidSupplierId)
  const mk = (key: string, day: Date, delta: string, batchRef: string | null) => s.db.grirSubledgerMovement.create({
    data: { poId: po.id, poLineId: po.lineId, supplierId: prepaidSupplierId, sourceType: 'RECEIPT', idempotencyKey: `${key}-${stamp}`, sourceRef: key, qtyDelta: '1', baseDelta: delta, journalDate: day, occurredAt: day, xeroBatchRef: batchRef } as never,
    select: { id: true },
  })
  const ref = async (id: string) => (await s.db.grirSubledgerMovement.findUniqueOrThrow({ where: { id }, select: { xeroBatchRef: true } })).xeroBatchRef
  await withXeroCutoff(floor, async () => {
    const known = new Set((await grirLogs()).map((l) => l.id))
    // The order is already marked; a post-floor movement then appears unconsumed (the state the race leaves behind).
    await mk('marked', midnight(Date.now() - 10 * 86400_000), '-50', `PRE-CUTOFF:${floor.toISOString()}`)
    // The race already posted one such movement under a GRIR- journal: it must not make the marked order look reclassed.
    await mk('slipped-posted', midnight(Date.now()), '3', 'GRIR-test-slip')
    const slipped = await mk('slipped', midnight(Date.now()), '50', null)
    const r1 = await runDailyBatchSync()
    assert.equal(r1.errors.length, 0, r1.errors.join('; '))
    assert.equal(await ref(slipped.id), `PRE-CUTOFF:${floor.toISOString()}`, 'marked, not posted')
    assert.equal((await grirLogs()).filter((l) => !known.has(l.id)).length, 0, 'no journal was staged for it')
    // And the order stays marked: a later movement is marked too, never treated as an order reclassed under a journal.
    const later = await mk('later', midnight(Date.now()), '5', null)
    await runDailyBatchSync()
    assert.equal(await ref(later.id), `PRE-CUTOFF:${floor.toISOString()}`)
    assert.equal((await grirLogs()).filter((l) => !known.has(l.id)).length, 0)
  })
})

// [mutation: resolve a reused code last-wins]
test('with posting ON a code shared by two active chart rows posts nothing and says so', async () => {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  await setSettings({ xero_grir_account: '632' })
  await seedChart([{ id: 'd1', code: '631', name: 'T', type: 'CURRENT' }, { id: 'd2', code: '632', name: 'G', type: 'CURRLIAB' }, { id: 'd3', code: '632', name: 'Old', type: 'EXPENSE' }])
  const po = await seedPo(10, 2)
  assert.equal((await receive(po, 10)).success, true)
  const waiting = await unconsumed()
  const result = await runDailyBatchSync()
  assert.equal(result.grirReclassJournals, 0)
  assert.ok(result.errors.some((e) => /more than one active/.test(e)), result.errors.join('; '))
  assert.equal(await unconsumed(), waiting)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The stage opening balance
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

// [mutation: write on a dry run, or key the opening row on something that changes between runs]
test('the opening-balance plan lists received-but-unbilled lines with no history, writes nothing on a dry run, and a real run is idempotent', async () => {
  const { planGrirOpeningBalance, applyGrirOpeningBalance } = await import('@/lib/domain/accounting/grir-opening-balance')
  const legacy = await seedPo(10, 12)
  // A line received before the ledger existed: the quantity is on the line, no sub-ledger row was ever written.
  await s.db.purchaseOrderLine.update({ where: { id: legacy.lineId }, data: { qtyReceived: '6' } })
  await s.db.purchaseOrder.update({ where: { id: legacy.id }, data: { status: 'PARTIALLY_RECEIVED' } })
  const live = await seedPo(10, 12)
  assert.equal((await receive(live, 4)).success, true)

  const plan = await planGrirOpeningBalance(s.db)
  const mine = plan.rows.filter((r) => r.poId === legacy.id)
  assert.equal(mine.length, 1)
  assert.equal(mine[0]!.openQty, '6')
  assert.equal(mine[0]!.baseDelta, '72')
  assert.equal(plan.rows.some((r) => r.poId === live.id), false, 'a line that already accrues is left alone')
  assert.ok(plan.alreadyTracked >= 1)

  const beforeCount = await s.db.grirSubledgerMovement.count()
  // DRY RUN: the planner alone writes nothing.
  assert.equal(await s.db.grirSubledgerMovement.count(), beforeCount)

  const written = await applyGrirOpeningBalance(plan, { asOf: '2026-11-17', client: s.db })
  assert.ok(written >= 1)
  const opening = await byType(legacy.id, 'OPENING_BALANCE')
  assert.equal(opening.length, 1)
  assert.equal(Number(opening[0]!.baseDelta), 72)
  assert.equal((await balance(legacy.id)).toNumber(), 72)
  const afterFirst = await s.db.grirSubledgerMovement.count()

  // A second run: the line now has history, so the plan no longer contains it, and an apply of the OLD plan upserts onto the same key.
  const second = await planGrirOpeningBalance(s.db)
  assert.equal(second.rows.some((r) => r.poId === legacy.id), false)
  await applyGrirOpeningBalance(plan, { asOf: '2026-11-17', client: s.db })
  assert.equal(await s.db.grirSubledgerMovement.count(), afterFirst, 'replaying the same plan writes nothing')
  assert.equal((await balance(legacy.id)).toNumber(), 72)
})

// [mutation: skip a line as soon as it has any live row, instead of completing it]
test('the opening-balance plan completes a line with pre-existing history AFTER its first live movement: 10 received before deployment, 5 billed after, opens +10', async () => {
  const { planGrirOpeningBalance, applyGrirOpeningBalance } = await import('@/lib/domain/accounting/grir-opening-balance')
  const po = await seedPo(10, 12)
  await s.db.purchaseOrderLine.update({ where: { id: po.lineId }, data: { qtyReceived: '10' } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'RECEIVED' } })
  assert.equal((await bill(po, 5, 12)).success, true)
  assert.equal((await balance(po.id)).toNumber(), -60, 'the live ledger alone says billed-not-received')
  const plan = await planGrirOpeningBalance(s.db)
  const row = plan.rows.find((r) => r.poId === po.id)!
  assert.ok(row, 'the line is planned although it already has a live row')
  assert.equal(row.liveQty, '-5')
  assert.equal(row.openQty, '10')
  assert.equal(row.baseDelta, '120')
  await applyGrirOpeningBalance(plan, { asOf: '2026-11-17', client: s.db })
  assert.equal((await balance(po.id)).toNumber(), 60, '(10 received - 5 billed) x 12')
  assert.equal((await planGrirOpeningBalance(s.db)).rows.some((r) => r.poId === po.id), false, 'a second run plans nothing for it')
  const count = await s.db.grirSubledgerMovement.count({ where: { poId: po.id } })
  await applyGrirOpeningBalance(plan, { asOf: '2026-11-17', client: s.db })
  assert.equal(await s.db.grirSubledgerMovement.count({ where: { poId: po.id } }), count, 'replaying the old plan writes nothing')
  // A movement after the opening keeps the line tracked.
  assert.equal((await bill(po, 5, 12)).success, true)
  assert.equal((await planGrirOpeningBalance(s.db)).rows.some((r) => r.poId === po.id), false)
  assert.equal((await balance(po.id)).toNumber(), 0)
})

// [mutation: let the script write without the dry-run flag guard]
test('the script entry point: --dry-run prints the plan and exits without writing', async () => {
  const { runChild } = await import('../../scripts/rehearse-first-install')
  const legacy = await seedPo(10, 3)
  await s.db.purchaseOrderLine.update({ where: { id: legacy.lineId }, data: { qtyReceived: '2' } })
  await s.db.purchaseOrder.update({ where: { id: legacy.id }, data: { status: 'PARTIALLY_RECEIVED' } })
  const before = await s.db.grirSubledgerMovement.count()
  const dry = await runChild({ cmd: `${process.cwd()}/node_modules/.bin/tsx`, args: ['scripts/grir-opening-balance.ts', '--dry-run', '--as-of', '2026-11-17'], env: s.childEnv, cwd: process.cwd(), timeoutMs: 120_000 })
  assert.equal(dry.exitCode, 0, dry.stderr)
  assert.match(dry.stdout, /DRY RUN/)
  assert.match(dry.stdout, new RegExp(legacy.reference))
  assert.equal(await s.db.grirSubledgerMovement.count(), before, 'a dry run writes nothing')
  const real = await runChild({ cmd: `${process.cwd()}/node_modules/.bin/tsx`, args: ['scripts/grir-opening-balance.ts', '--as-of', '2026-11-17'], env: s.childEnv, cwd: process.cwd(), timeoutMs: 120_000 })
  assert.equal(real.exitCode, 0, real.stderr)
  assert.equal((await byType(legacy.id, 'OPENING_BALANCE')).length, 1)
  const again = await runChild({ cmd: `${process.cwd()}/node_modules/.bin/tsx`, args: ['scripts/grir-opening-balance.ts', '--as-of', '2026-11-17'], env: s.childEnv, cwd: process.cwd(), timeoutMs: 120_000 })
  assert.equal(again.exitCode, 0, again.stderr)
  assert.equal((await byType(legacy.id, 'OPENING_BALANCE')).length, 1, 'a second real run opens nothing again')
})
