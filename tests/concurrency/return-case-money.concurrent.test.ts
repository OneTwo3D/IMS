/**
 * Money faults of return cases: what goodwill and units may claim together, a single part of a kit, an order with a discount, and
 * claims that have to stay payable. Prices are 10 a unit and a unit costs 4.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100
const five = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const two = { lines: [5, 5], layers: [{ wh: 'A' as const, qty: 10, cost: 4 }] }
const goodwill = (value: number) => ({ amounts: [{ kind: 'GOODWILL' as const, agreedNet: value }] })

const request = async (w: CaseRefundWorld, qty: number, extra: { amounts?: Array<{ kind: 'GOODWILL' | 'SHIPPING'; agreedNet: number; salesOrderLineId?: string | null }> } = {}) => {
  const service = await import('@/lib/domain/returns/service')
  return (await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: qty > 0 ? [{ salesOrderLineId: w.lines[0]!, qty }] : [], amounts: extra.amounts },
    'SUPPORT', new Date(), w.db,
  )).id
}
/** Requests the refund of a case, posts it, and says what it came to without VAT. */
const refundOf = async (w: CaseRefundWorld, caseId: string, how: Record<string, unknown> = {}) => {
  const made = await w.request(caseId, how)
  await w.post()
  return r2(n((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId }, select: { totalForeign: true } })).totalForeign))
}

test('goodwill without a line and units together stay within what the items were paid', { skip }, async () => {
  // 5 units of 10 with 25 off the order and 10 shipping: the items were paid 25.
  for (const first of ['goodwill', 'units'] as const) {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10 }, async (w) => {
      await w.batch()
      const open = (which: 'goodwill' | 'units', value: number) => (which === 'units' ? w.open('CANCEL', value) : w.open('CANCEL', 0, goodwill(value)))
      const second = first === 'goodwill' ? 'units' : 'goodwill'
      await open(first, first === 'units' ? 3 : 20)
      await assert.rejects(() => open(second, second === 'units' ? 3 : 20), /left to refund on the items of this order/, first)
      assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 1)
    })
  }
  // Within the items' money both are accepted, and each gets what was approved, whichever is paid first.
  for (const first of ['goodwill', 'units'] as const) {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10 }, async (w) => {
      await w.batch()
      const units = await w.open('CANCEL', 3)
      const money = await w.open('CANCEL', 0, goodwill(10))
      const got: Record<string, number> = {}
      for (const which of first === 'units' ? ['units', 'money'] : ['money', 'units']) got[which] = await refundOf(w, which === 'units' ? units : money)
      assert.deepEqual(got, { units: 15, money: 10 }, `${first} first`)
    })
  }
})

test('goodwill is spread over money no other case claims, so units claimed before it are paid in full', { skip }, async () => {
  await withCaseRefunds(two, async (w) => {
    await w.batch()
    const units = await w.open('CANCEL', 5)
    const money = await w.open('CANCEL', 0, goodwill(30))
    assert.equal(await refundOf(w, money), 30)
    assert.equal(await refundOf(w, units), 50)
  })
})

test('shipping claims of several cases together stay within the shipping', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10 }, async (w) => {
    await w.batch()
    const shipping = (value: number) => request(w, 0, { amounts: [{ kind: 'SHIPPING', agreedNet: value }] })
    await shipping(6)
    await assert.rejects(() => shipping(6), /Only 4\.00 GBP without VAT of the shipping is left to claim/)
    await shipping(4)
  })
})

test('claims that add up to the whole order can be requested once the unsent goods are sent', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    const money = await w.open('CANCEL', 0, goodwill(50))
    await assert.rejects(() => w.request(money), /or request this refund after they have been sent/)
    await w.ship([5])
    await w.batch()
    assert.equal(await refundOf(w, money), 50)
  })
})

// A kit line: one kit is part A once and part B twice, and sells for 10.
const kits = (count: number) => ({ lines: [count], layers: [{ wh: 'A' as const, qty: count, cost: 4 }], kit: true })

/** All the kits sent and booked in the books, with the two part ids and ways to claim and approve single parts. */
async function sentKits(w: CaseRefundWorld, count: number) {
  await w.batch()
  await w.ship([count])
  await w.batch()
  const service = await import('@/lib/domain/returns/service')
  const line = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { productId: true } })
  const parts = (await w.db.productComponent.findMany({ where: { productId: line.productId! }, orderBy: { qty: 'asc' }, select: { componentId: true } })).map((row) => row.componentId)
  const open = async (part: number, qty: number) => (await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: w.lines[0]!, qty, componentProductId: parts[part]! }] },
    'SUPPORT', new Date(), w.db,
  )).id
  const approve = async (caseId: string, agreedNet?: number) => {
    const row = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId }, select: { id: true } })
    await service.approveReturnCase(caseId, { actorId: null, lines: [{ caseLineId: row.id, route: 'RETURN', ...(agreedNet === undefined ? {} : { agreedNet }) }] }, new Date(), w.db)
  }
  return { open, approve }
}
const early = { payBeforeGoods: { reason: 'agreed' } }
const stageOf = async (w: CaseRefundWorld, caseId: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { stage: true } })).stage

test('a single part of a kit is approved only with an amount, and is paid that amount, not the price of a kit', { skip }, async () => {
  await withCaseRefunds(kits(1), async (w) => {
    const { open, approve } = await sentKits(w, 1)
    const first = await open(0, 1)
    await assert.rejects(() => approve(first), /amount to pay for the single part/)
    await approve(first, 4)
    // The second part of the same kit is still paid, at its own agreed amount.
    const second = await open(1, 2)
    await approve(second, 6)
    assert.equal(await refundOf(w, first, early), 4)
    assert.equal(await refundOf(w, second, early), 6)
  })
})

test('claims of single parts count as the kits they break, not as one kit each, for a refund made on the order', { skip }, async () => {
  await withCaseRefunds(kits(2), async (w) => {
    const { open, approve } = await sentKits(w, 2)
    for (const part of [0, 1]) await approve(await open(part, 1), 2)
    // One kit is broken into; the other and 16 of the money are free.
    const { accountingSettings } = await import('./shop-refund-fixtures')
    const made = await w.rig.createSalesOrderRefund(w.db, {
      orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'kit', qty: 1, totalBase: 10 }], reason: 'Customer refund',
      creditNotePrefix: `P${randomUUID().slice(0, 6)}-`, deriveSaleLineNetsFromStoredBalance: true, accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(made.success, true, made.success ? '' : made.error)
    assert.equal((await w.refunds()).length, 1)
  })
})

test('parts paid back do not count as kits: the other whole kit is still paid in full', { skip }, async () => {
  await withCaseRefunds(kits(2), async (w) => {
    const { open, approve } = await sentKits(w, 2)
    const part = await open(1, 2)
    await approve(part, 6)
    assert.equal(await refundOf(w, part, early), 6)
    const whole = await w.open('RETURN', 1)
    assert.equal(await refundOf(w, whole, early), 10)
  })
})

test('an undecided claim of a single part claims no money, so goodwill up to the order is still open', { skip }, async () => {
  await withCaseRefunds(kits(1), async (w) => {
    const { open } = await sentKits(w, 1)
    await open(0, 1)
    await w.open('CANCEL', 0, goodwill(10))
    assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 2)
  })
})

test('agreed amounts on a discounted order are paid to the penny, and the claims after them in full', { skip }, async () => {
  // 5 units of 10 with 25 off: 2 units agreed at 8, then 3 units at half price.
  await withCaseRefunds({ ...five, discount: 25, vat: 0.2 }, async (w) => {
    await w.batch()
    const service = await import('@/lib/domain/returns/service')
    const agreed = await request(w, 2)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: agreed }, select: { id: true } })
    await service.approveReturnCase(agreed, { actorId: null, lines: [{ caseLineId: line.id, route: 'CANCEL', agreedNet: 8 }] }, new Date(), w.db)
    assert.equal(await refundOf(w, agreed), 8)
    assert.equal(await refundOf(w, await w.open('CANCEL', 3)), 15)
  })
})

test('"the rest follows" carries the rest of the order discount with it: sales, discount and VAT come out as one refund would', { skip }, async () => {
  for (const vat of [0, 0.2]) {
    await withCaseRefunds({ ...five, discount: 25, vat }, async (w) => {
      await w.batch()
      // 4 units: 40 at their price, 20 off. The shop pays 12 of the 20 net.
      const caseId = await w.open('CANCEL', 4)
      const { refundId } = await w.request(caseId)
      await w.post()
      const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
      const orderNumber = Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10)
      await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: String(orderNumber) } })
      const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
      const at = `${new Date().toISOString().slice(0, 10)}T10:00:00`
      const gross = r2(12 * (1 + vat))
      try {
        await syncWcRefund(orderNumber, { id: 1_000_000 + Math.floor(Math.random() * 900_000_000), parent_id: 1, date_created: at, date_created_gmt: at, amount: gross.toFixed(2), reason: '', refunded_by: 1, refunded_payment: true, meta_data: [], line_items: [], shipping_lines: [], fee_lines: [] } as never, { db: w.db as never })
        const { readCaseShopPayments } = await import('@/lib/domain/returns/case-shop-payment-view')
        const [payment] = await readCaseShopPayments(w.db as never, w.s.orderId, caseId)
        const { answerCaseShopPayment } = await import('@/lib/domain/returns/case-shop-payment')
        await answerCaseShopPayment(w.db as never, { actorId: null, caseId, parkId: payment!.parkId, refundId, answer: 'REST_FOLLOWS' })
        await w.post()
      } finally {
        await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
      }
      const refunds = await w.refunds()
      const figures = refunds.map((refund) => {
        const of = (kind: string) => r2(refund.lines.filter((row) => row.lineKind === kind).reduce((sum, row) => sum + n(row.totalForeign), 0))
        return { sale: of('sale'), discount: of('discount'), total: r2(n(refund.totalForeign)) }
      })
      assert.deepEqual(figures, [{ sale: 24, discount: -12, total: 12 }, { sale: 16, discount: -8, total: 8 }], `vat ${vat}`)
      const rest = refunds[1]!
      await markCaseRefundPaid({ caseId, refundId: rest.id, day: new Date().toISOString().slice(0, 10), reference: 'bank 2', actorId: null, paidIn: 'BANK' })
      await w.post()
      const paid = await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, select: { paidGrossForeign: true } })
      assert.equal(r2(paid.reduce((sum, row) => sum + n(row.paidGrossForeign), 0)), r2(20 * (1 + vat)))
      // Its credit note: sales at the items' price and the discount account for its share, both at the order's VAT.
      const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: rest.id, type: 'CREDIT_NOTE' }, select: { payload: true } })
      // (By account: the refund's rows are read without an order, and a row that has since been updated can come back last.)
      assert.deepEqual(
        (note.payload as { lines: Array<{ accountCode: string; unitAmount: number; taxRatePosted: number }> }).lines
          .map((row) => [row.accountCode, row.unitAmount, row.taxRatePosted] as const).sort(([a], [b]) => a.localeCompare(b)),
        [['4000', 16, vat], ['4020', -8, vat]],
      )
      // The last unit, with the discount that is left for it.
      assert.equal(await refundOf(w, await w.open('CANCEL', 1)), 5)
    })
  }
})

const withdrawRefund = async (caseId: string, refundId: string) => (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
/** What the books hold for the order: allocated stock, unearned revenue and sales, over the batch journals and the refunds' own. */
const balances = async (w: CaseRefundWorld) => {
  const books = await w.books()
  return { allocated: r2(books.allocated + await w.refundNet('1210')), unearned: r2(books.unearned + await w.refundNet('2100')), sales: r2(books.sales + await w.refundNet('4000')) }
}
const deferred = async (w: CaseRefundWorld) => n((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { unearnedRevenueAmount: true } })).unearnedRevenueAmount)

/** Ends the case, reserves the stock again and ships everything: the books are then as if no refund had been asked for. */
async function endAndFinish(w: CaseRefundWorld, caseId: string, label: string) {
  const service = await import('@/lib/domain/returns/service')
  await service.withdrawReturnCase(caseId, { actorId: null }, new Date(), w.db)
  const { autoAllocateOrder } = await import('@/app/actions/allocation')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  await autoAllocateOrder(w.s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS } as never)
  await assertFinished(w, { sent: 5, kept: 50 }, label)
}

test('a request the first nightly batch took out of the deferred revenue can be withdrawn, and the books come out right', { skip }, async () => {
  for (const variant of [{ label: 'at once', ship: 0, shipping: 0 }, { label: 'one unit sent between', ship: 1, shipping: 0 }, { label: 'with shipping', ship: 0, shipping: 10 }]) {
    await withCaseRefunds({ ...five, shipping: variant.shipping }, async (w) => {
      const caseId = await w.open('CANCEL', 2)
      const { refundId } = await w.request(caseId)
      await w.batch()
      const { deferralAdjustmentRef } = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deferralAdjustmentRef: true } })
      assert.ok(deferralAdjustmentRef, `${variant.label}: the batch took the request out of the deferral`)
      if (variant.ship) {
        await w.ship([variant.ship])
        await w.batch()
      }
      const before = { stored: await deferred(w), ...await balances(w) }
      await withdrawRefund(caseId, refundId)
      await w.post()
      // The 20 of the two units is deferred revenue again, and no longer a reversal of sales.
      const after = { stored: await deferred(w), ...await balances(w) }
      assert.deepEqual([r2(after.stored - before.stored), r2(after.unearned - before.unearned), r2(after.sales - before.sales)], [20, -20, 20], `${variant.label} ${JSON.stringify({ before, after })}`)
      assert.equal((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deferralAdjustmentRef: true } })).deferralAdjustmentRef, null)
      // The next batch adds nothing of its own about it.
      await w.batch()
      assert.equal(await deferred(w), after.stored, variant.label)
      await endAndFinish(w, caseId, `${variant.label}, finished`)
    })
  }
})

test('the sweep that rebuilds lost batch journals rebuilds what a withdrawn request had taken out', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    const caseId = await w.open('CANCEL', 2)
    const { refundId } = await w.request(caseId)
    await w.batch()
    await withdrawRefund(caseId, refundId)
    await w.batch()
    const before = await balances(w)
    // The journals of the order's first batch are lost, as after a crash before they were stored.
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { revenueDeferredBatchRef: true } })
    const netted = await w.db.salesOrderRefundDeletion.findUniqueOrThrow({ where: { refundId }, select: { reversal: true } })
    const references = [order.revenueDeferredBatchRef!, (netted.reversal as { netted: { ref: string } }).netted.ref]
    const gone = await w.db.accountingSyncLog.deleteMany({ where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceId: { in: references } } })
    assert.equal(gone.count, 2)
    const { recreateMissingDailyBatchLogs } = await import('@/lib/connectors/xero/daily-sync')
    const { getXeroSettings } = await import('@/lib/connectors/xero/settings')
    await recreateMissingDailyBatchLogs(await getXeroSettings(), 'GBP')
    await w.post()
    assert.equal(await w.db.accountingSyncLog.count({ where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceId: { in: references } } }), 2)
    assert.deepEqual(await balances(w), before)
    await endAndFinish(w, caseId, 'rebuilt, finished')
  })
})

test('a request the batch took out is not withdrawn where its part cannot be told: journal gone, or goods sent before payment and a second request', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    const first = await w.open('CANCEL', 2)
    const { refundId } = await w.request(first)
    const second = await w.open('CANCEL', 1)
    await w.request(second)
    await w.batch()
    await w.ship([1])
    const shipment = await w.db.shipment.findFirstOrThrow({ where: { orderId: w.s.orderId }, select: { id: true } })
    await w.db.shipment.update({ where: { id: shipment.id }, data: { cogsRelievedFromInventoryAt: new Date() } })
    await assert.rejects(() => withdrawRefund(first, refundId), /cannot take that back/)
    await w.db.shipment.update({ where: { id: shipment.id }, data: { cogsRelievedFromInventoryAt: null } })
    const { deferralAdjustmentRef } = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deferralAdjustmentRef: true } })
    await w.db.accountingSyncLog.deleteMany({ where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceId: deferralAdjustmentRef! } })
    await assert.rejects(() => withdrawRefund(first, refundId), /cannot take that back/)
    assert.equal(await w.db.salesOrderRefund.count({ where: { orderId: w.s.orderId, deletedAt: null } }), 2)
  })
})

/** A small repeatable random source. */
function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { int: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)), chance: (p: number) => next() < p }
}

type Claim = { line: number; units: number; goodwill: number; goodwillLine: number | null; shipping: number }

/**
 * Lines of 2 and 3 units, all sent. Cases claim units, goodwill (for a line or for none) and shipping in any order, and are then paid in any
 * order. A case is refused exactly when it claims more than is left, an accepted one is paid what was approved (its units no more than is left
 * of the money paid for their line), and the books come out right.
 */
async function claimsHistory(seed: number): Promise<string | null> {
  const r = random(seed)
  const discount = r.chance(0.6) ? 25 : 0
  const shipping = r.chance(0.5) ? 10 : 0
  const vat = r.chance(0.3) ? 0.2 : 0
  const share = (50 - discount) / 50
  const log: string[] = []
  try {
    await withCaseRefunds({ lines: [2, 3], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }], discount, shipping, vat }, async (w) => {
      await w.batch()
      await w.ship([2, 3])
      await w.batch()
      const service = await import('@/lib/domain/returns/service')
      const accepted: Array<Claim & { id: string }> = []
      const lineQty = [2, 3]
      for (let attempt = 0; attempt < 7; attempt++) {
        const claim: Claim = { line: r.int(0, 1), units: r.chance(0.6) ? r.int(1, 2) : 0, goodwill: r.chance(0.5) ? r.int(1, 15) : 0, goodwillLine: r.chance(0.4) ? r.int(0, 1) : null, shipping: shipping && r.chance(0.2) ? r.int(1, 10) : 0 }
        if (!claim.units && !claim.goodwill && !claim.shipping) claim.units = 1
        if (!claim.goodwill) claim.goodwillLine = null
        const all = [...accepted, claim]
        const sum = (of: (entry: Claim) => number) => all.reduce((total, entry) => total + of(entry), 0)
        const unitsOn = (line: number) => sum((entry) => (entry.line === line ? entry.units : 0))
        const goodwillOn = (line: number) => sum((entry) => (entry.goodwillLine === line ? entry.goodwill : 0))
        if (claim.units && unitsOn(claim.line) > lineQty[claim.line]!) continue
        const goodwillAll = sum((entry) => entry.goodwill)
        const touched = [claim.units ? claim.line : null, claim.goodwill ? claim.goodwillLine : null].filter((line): line is number => line !== null)
        const tooMuch = touched.some((line) => goodwillOn(line) > 0 && goodwillOn(line) + 10 * unitsOn(line) > 10 * lineQty[line]!)
          || ((claim.units > 0 || claim.goodwill > 0) && goodwillAll > 0 && goodwillAll + 10 * share * sum((entry) => entry.units) > 50 * share + 0.02)
          || (claim.shipping > 0 && sum((entry) => entry.shipping) > claim.shipping && sum((entry) => entry.shipping) > shipping)
        const text = JSON.stringify(claim)
        const opened = await service.openReturnCase({
          orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(),
          lines: claim.units ? [{ salesOrderLineId: w.lines[claim.line]!, qty: claim.units }] : [],
          amounts: [
            ...(claim.goodwill ? [{ kind: 'GOODWILL' as const, agreedNet: claim.goodwill, salesOrderLineId: claim.goodwillLine === null ? null : w.lines[claim.goodwillLine]! }] : []),
            ...(claim.shipping ? [{ kind: 'SHIPPING' as const, agreedNet: claim.shipping }] : []),
          ],
        }, 'SUPPORT', new Date(), w.db).then((made) => made.id, (error: Error) => error)
        log.push(`${text}${typeof opened === 'string' ? '' : ' refused'}`)
        assert.equal(typeof opened !== 'string', tooMuch, `refusal of ${text}: ${typeof opened === 'string' ? 'accepted' : opened.message}`)
        if (typeof opened !== 'string') continue
        const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened }, select: { id: true } })
        await service.approveReturnCase(opened, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'RETURN' as const })) }, new Date(), w.db)
        accepted.push({ ...claim, id: opened })
      }
      let paid = 0
      // What was paid for each line and has not gone back: units take no more than that, so goodwill named on the line comes off them
      // (a case may state goodwill up to the line's price, before the discount; it is paid as stated).
      const room = lineQty.map((qty) => 10 * share * qty)
      const order = [...accepted]
      while (order.length > 0) {
        const [next] = order.splice(r.int(0, order.length - 1), 1)
        const got = await refundOf(w, next!.id, early)
        const made = (await w.refunds()).at(-1)!
        const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
        await markCaseRefundPaid({ caseId: next!.id, refundId: made.id, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null })
        await w.post()
        if (next!.goodwillLine !== null) room[next!.goodwillLine]! -= next!.goodwill
        const units = next!.units ? Math.max(0, Math.min(10 * share * next!.units, room[next!.line]!)) : 0
        if (next!.units) room[next!.line]! -= units
        const approved = r2(units + next!.goodwill + Math.min(next!.shipping, shipping))
        log.push(`paid ${got} of ${approved}`)
        assert.ok(Math.abs(got - approved) <= 0.011, `paid ${got}, approved ${approved}`)
        paid = r2(paid + got)
      }
      assert.ok(paid <= 50 - discount + shipping + 0.02, `paid ${paid} of an order of ${50 - discount + shipping}`)
      await assertFinished(w, { sent: 5, kept: r2(50 - paid) }, 'finished')
    })
    return null
  } catch (error) {
    return `seed ${seed} [discount ${discount} shipping ${shipping} vat ${vat}] ${log.join(' | ')}: ${(error as Error).message.slice(0, 500)}`
  }
}

/** The order's shipping is not taxed, its items are: the order's own rate (the shipping's) is 0 %, the lines keep theirs, and the discount is off the items. */
async function untaxedShipping(w: CaseRefundWorld, money: { discount: number; shipping: number; vat: number; fx: number }) {
  const { db, rig } = w
  const D = (value: number) => new rig.Prisma.Decimal(value.toFixed(4))
  const suffix = randomUUID().slice(0, 8)
  const zero = await db.taxRate.create({ data: { name: `money zero ${suffix}`, rate: D(0), usedFor: 'SALES', accountingTaxType: `ZERO_${suffix}`, active: true } })
  const line = await db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { taxRateId: true, taxRate: { select: { accountingTaxType: true } } } })
  const { discount, shipping, vat, fx } = money
  const tax = (50 - discount) * vat
  const total = 50 - discount + shipping + tax
  const split = [{ taxRateId: line.taxRateId!, accountingTaxType: line.taxRate!.accountingTaxType!, reverseCharge: false, rate: vat, netForeign: discount, taxForeign: discount * vat, netBase: discount / fx, taxBase: (discount * vat) / fx }]
  await db.salesOrder.update({
    where: { id: w.s.orderId },
    data: { taxRateName: zero.name, taxRatePercent: D(0), taxForeign: D(tax), taxBase: D(tax / fx), totalForeign: D(total), totalBase: D(total / fx), ...(discount ? { discountTaxSplit: split as never } : {}) },
  })
  return async () => { await db.taxRate.update({ where: { id: zero.id }, data: { active: false } }) }
}

/** What the refunds of an order of one line add up to, net and with the VAT each row is credited with. */
async function refunded(w: CaseRefundWorld) {
  const rows = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, select: { lines: { select: { lineKind: true, totalForeign: true, totalBase: true, accountingTaxType: true } } } })).flatMap((refund) => refund.lines)
  const rates = new Map((await w.db.taxRate.findMany({ where: { accountingTaxType: { in: rows.map((row) => row.accountingTaxType!) } }, select: { accountingTaxType: true, rate: true } })).map((rate) => [rate.accountingTaxType, n(rate.rate)]))
  const sum = (of: (row: (typeof rows)[number]) => number) => r2(rows.reduce((total, row) => total + of(row), 0))
  return {
    items: sum((row) => (row.lineKind === 'shipping' ? 0 : n(row.totalForeign))),
    shipping: sum((row) => (row.lineKind === 'shipping' ? n(row.totalForeign) : 0)),
    base: sum((row) => n(row.totalBase)),
    gross: sum((row) => n(row.totalForeign) * (1 + (rates.get(row.accountingTaxType!) ?? 99))),
  }
}

/**
 * One line of 5, all sent, mostly with an order discount and shipping (taxed as the items are, or not). Goodwill, units and shipping are
 * claimed one after the other, each paid before the next is opened. Units are never refused and are paid their price or the money left for
 * the items, whichever is less; goodwill within that money is paid whole, and so is the shipping, whatever was paid before it.
 */
async function paidThenClaimedHistory(seed: number): Promise<string | null> {
  const r = random(seed)
  const discount = [0, 5, 25, 25][r.int(0, 3)]!
  const vat = r.chance(0.5) ? 0.2 : 0
  const shipping = r.chance(0.7) ? 10 : 0
  const shippingUntaxed = vat > 0 && shipping > 0 && r.chance(0.5)
  const fx = r.chance(0.3) ? 1.25 : 1
  const price = (50 - discount) / 5
  const log: string[] = []
  try {
    await withCaseRefunds({ ...five, discount, vat, shipping, fx, ...(fx === 1 ? {} : { currency: 'EUR' }) }, async (w) => {
      const retire = shippingUntaxed ? await untaxedShipping(w, { discount, shipping, vat, fx }) : null
      await w.batch()
      await w.ship([5])
      await w.batch()
      const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
      const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
      let left = 50 - discount
      let units = 5
      let shippingLeft = shipping
      for (let attempt = 0; attempt < 7 && (left > 0.005 || shippingLeft > 0); attempt++) {
        if (shippingLeft > 0 && (left <= 0.005 || r.chance(0.2))) {
          log.push(`shipping ${shippingLeft}`)
          const caseId = await w.open('CANCEL', 0, { amounts: [{ kind: 'SHIPPING', agreedNet: shippingLeft }] })
          assert.equal(await refundOf(w, caseId, early), shippingLeft)
          const made = (await w.refunds()).at(-1)!
          await markCaseRefundPaid({ caseId, refundId: made.id, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidIn: 'BANK' })
          await w.post()
          shippingLeft = 0
          continue
        }
        const gift = units === 0 || r.chance(0.4)
        const value = gift ? r.int(1, Math.min(15, Math.floor(left))) : r.int(1, Math.min(3, units))
        const expected = gift ? value : r2(Math.min(price * value, left))
        log.push(`${gift ? 'goodwill' : 'units'} ${value} of left ${left}`)
        const caseId = gift ? await w.open('CANCEL', 0, goodwill(value)) : await w.open('RETURN', value)
        assert.equal((await previewCaseRefund(caseId, early)).totalForeign, expected, 'shown')
        assert.equal(await refundOf(w, caseId, early), expected)
        const made = (await w.refunds()).at(-1)!
        await markCaseRefundPaid({ caseId, refundId: made.id, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidIn: 'BANK' })
        await w.post()
        left = r2(left - expected)
        if (!gift) units -= value
        const sofar = await refunded(w)
        assert.ok(sofar.items <= 50 - discount + 0.005, `items ${sofar.items} of ${50 - discount}`)
        assert.ok(sofar.gross <= (50 - discount) * (1 + vat) + shipping * (1 + (shippingUntaxed ? 0 : vat)) + 0.02, `gross ${sofar.gross}`)
      }
      const lines = (await w.refunds()).flatMap((refund) => refund.lines)
      const of = (kind: string) => r2(lines.filter((row) => row.lineKind === kind).reduce((sum, row) => sum + n(row.totalForeign), 0))
      assert.ok(of('sale') <= 50 && -of('discount') <= discount && r2(of('sale') + of('discount')) === r2(50 - discount - left), `sale ${of('sale')} discount ${of('discount')} left ${left}`)
      assert.equal(of('shipping'), r2(shipping - shippingLeft))
      const all = await refunded(w)
      assert.ok(Math.abs(all.base - (all.items + all.shipping) / fx) <= 0.02, `base ${all.base} of ${all.items + all.shipping}`)
      // assertFinished nets the sale of the items (50) against every credit note, the shipping's too.
      await assertFinished(w, { sent: 5, kept: r2(50 - (50 - discount - left) - (shipping - shippingLeft)), fx }, 'finished')
      await retire?.()
    })
    return null
  } catch (error) {
    return `seed ${seed} [discount ${discount} vat ${vat} shipping ${shipping}${shippingUntaxed ? ' untaxed' : ''} fx ${fx}] ${log.join(' | ')}: ${(error as Error).message.slice(0, 500)}`
  }
}

test('random claims opened after earlier ones were paid: units never refused, paid their price or the money left', { skip, timeout: 3_600_000 }, async () => {
  const [from, to] = process.env.RETURN_MONEY_SEEDS ? process.env.RETURN_MONEY_SEEDS.split('-').map(Number) : [1, 12]
  const failures: string[] = []
  for (let seed = from!; seed <= to!; seed++) {
    const failure = await paidThenClaimedHistory(seed)
    if (failure) failures.push(failure)
  }
  assert.deepEqual(failures, [])
})

test('random claims of units, goodwill and shipping: refused only when too much, paid as approved, books right', { skip, timeout: 3_600_000 }, async () => {
  const [from, to] = process.env.RETURN_MONEY_SEEDS ? process.env.RETURN_MONEY_SEEDS.split('-').map(Number) : [1, 12]
  const failures: string[] = []
  for (let seed = from!; seed <= (to ?? from)!; seed++) {
    const failure = await claimsHistory(seed)
    if (failure) failures.push(failure)
  }
  assert.deepEqual(failures, [])
})

/** Makes the order one of the shop's and delivers refunds of it. */
async function shopOrder(w: CaseRefundWorld, body: (deliver: (amount: string) => Promise<{ outcome: string }>) => Promise<void>) {
  const orderNumber = Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10)
  await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: String(orderNumber) } })
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const at = `${new Date().toISOString().slice(0, 10)}T10:00:00`
  try {
    await body((amount) => syncWcRefund(orderNumber, { id: 1_000_000 + Math.floor(Math.random() * 900_000_000), parent_id: 1, date_created: at, date_created_gmt: at, amount, reason: '', refunded_by: 1, refunded_payment: true, meta_data: [], line_items: [], shipping_lines: [], fee_lines: [] } as never, { db: w.db as never }) as never)
  } finally {
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
  }
}

test('a shop refund whose amount cannot be read is asked about on the case, not fetched again for ever', { skip }, async () => {
  await withCaseRefunds(five, async (w) => shopOrder(w, async (deliver) => {
    await w.batch()
    await w.request(await w.open('CANCEL', 2))
    assert.equal((await deliver('1,2.3x')).outcome, 'quarantined-refusal')
    assert.equal((await w.refunds()).length, 1)
  }))
})

test('a case refund of nothing raises no "Refund in WooCommerce" task', { skip }, async () => {
  await withCaseRefunds(five, async (w) => shopOrder(w, async () => {
    await w.batch()
    const caseId = await w.open('CANCEL', 1)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId }, select: { id: true } })
    await w.request(caseId, { amounts: { [`line:${line.id}`]: 0 } })
    assert.equal((await w.refunds()).length, 1)
    assert.equal(await w.db.wmsOperatorTask.count({ where: { orderId: w.s.orderId, reason: 'SHOP_REFUND_DUE' } }), 0)
  }))
})

test('an amount typed a penny under the one proposed is the amount requested', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 0, goodwill(10.0099))
    const amount = await w.db.returnCaseAmount.findFirstOrThrow({ where: { caseId }, select: { id: true } })
    await w.ship([5])
    await w.batch()
    assert.equal(await refundOf(w, caseId, { amounts: { [`amount:${amount.id}:${w.lines[0]!}`]: 10 } }), 10)
  })
})

test('own-price units after goodwill on a discounted order are paid their price or the money left, never refused', { skip }, async () => {
  // Prices 10, the figures are: discount, goodwill paid first, units asked, what the units must be paid.
  for (const [discount, gift, units, expected] of [[25, 10, 5, 15], [25, 10, 4, 15], [25, 1, 5, 24], [5, 5, 5, 40], [25, 10, 2, 10]] as const) {
    for (const vat of [0, 0.2]) {
      await withCaseRefunds({ ...five, discount, vat }, async (w) => {
        const label = `discount ${discount} goodwill ${gift} units ${units} vat ${vat}`
        await w.batch()
        await w.ship([5])
        await w.batch()
        assert.equal(await refundOf(w, await w.open('CANCEL', 0, goodwill(gift))), gift)
        const caseId = await w.open('RETURN', units)
        const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
        const shown = await previewCaseRefund(caseId, early)
        assert.equal(shown.totalForeign, expected, label)
        assert.equal(await refundOf(w, caseId, early), expected, label)
        const stored = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId, returnCaseId: caseId }, select: { totalForeign: true, lines: { select: { lineKind: true, totalForeign: true } } } })
        assert.equal(r2(stored.lines.reduce((sum, row) => sum + n(row.totalForeign), 0)), expected, label)
        // The rest of the order, if any: sales and discount both end within the order's own, and the money is what was paid.
        if (units < 5 && gift + expected < 50 - discount) await refundOf(w, await w.open('RETURN', 5 - units), early)
        const lines = (await w.refunds()).flatMap((refund) => refund.lines)
        const of = (kind: string) => r2(lines.filter((row) => row.lineKind === kind).reduce((sum, row) => sum + n(row.totalForeign), 0))
        assert.deepEqual([of('sale'), of('discount'), r2(of('sale') + of('discount'))], [50, -discount, 50 - discount], `${label} ${JSON.stringify(lines.map((row) => [row.lineKind, n(row.totalForeign)]))}`)
      })
    }
  }
})

// 5 units of 10 with 25 off and 10 shipping: 25 was paid for the items. 10 of it goes back first, so the units have 15 left.
for (const [first, fx] of [['goodwill', 1], ['money', 1], ['goodwill', 1.25], ['money', 1.25]] as const) {
  test(`units on a discounted order are never paid from the shipping money, which can still be refunded (${first} first, fx ${fx})`, { skip }, async () => {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10, fx, ...(fx === 1 ? {} : { currency: 'EUR' }) }, async (w) => {
      const label = `${first} first, fx ${fx}`
      await w.batch()
      await w.ship([5])
      await w.batch()
      const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
      const paid = async (caseId: string) => {
        const got = await refundOf(w, caseId, early)
        await markCaseRefundPaid({ caseId, refundId: (await w.refunds()).at(-1)!.id, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidIn: 'BANK' })
        await w.post()
        return got
      }
      if (first === 'goodwill') assert.equal(await paid(await w.open('CANCEL', 0, goodwill(10))), 10)
      else await shopOrder(w, async (deliver) => { assert.equal((await deliver('10.00')).outcome, 'applied', label); await w.post() })
      const units = await w.open('RETURN', 5)
      const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
      assert.equal((await previewCaseRefund(units, early)).totalForeign, 15, label)
      assert.equal(await paid(units), 15, label)
      const shippingCase = await w.open('CANCEL', 0, { amounts: [{ kind: 'SHIPPING', agreedNet: 10 }] })
      assert.equal(await paid(shippingCase), 10, label)
      const all = await refunded(w)
      assert.deepEqual([all.items, all.shipping, all.gross, all.base], [25, 10, 35, r2(35 / fx)], label)
      // Every account ends at 0: what was invoiced on 4000 (sales 50), 4020 (discount 25) and 4010 (shipping 10) has all gone back.
      const rows = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, select: { lines: { select: { lineKind: true, totalForeign: true } } } })).flatMap((refund) => refund.lines)
      const of = (kind: string) => r2(rows.filter((row) => row.lineKind === kind).reduce((sum, row) => sum + n(row.totalForeign), 0))
      // A shop refund of money alone is one line of 10 of its own; it names no line and no discount.
      assert.deepEqual([of('sale'), of('discount'), of('shipping')], [50, -25, 10], `${label} ${JSON.stringify(rows.map((row) => [row.lineKind, n(row.totalForeign)]))}`)
      await assertFinished(w, { sent: 5, kept: 15, fx }, label)
    })
  })
}

test('lines at different VAT rates: units after goodwill are paid to the cent, rows, discount and gross agreeing', { skip }, async () => {
  await withCaseRefunds({ ...two, discount: 40 }, async (w) => {
    const D = (value: number) => new w.rig.Prisma.Decimal(value.toFixed(4))
    const suffix = randomUUID().slice(0, 8)
    const rate = await w.db.taxRate.create({ data: { name: `money VAT ${suffix}`, rate: D(0.2), usedFor: 'SALES', accountingTaxType: `MONEY_${suffix}`, active: true } })
    try {
      const zero = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { taxRateId: true } })
      await w.db.salesOrderLine.update({ where: { id: w.lines[1]! }, data: { taxRateId: rate.id, taxForeign: D(10), taxBase: D(10) } })
      const zeroRate = await w.db.taxRate.findUniqueOrThrow({ where: { id: zero.taxRateId! } })
      const entry = (taxRateId: string, value: number, accountingTaxType: string) => ({ taxRateId, rate: value, accountingTaxType, reverseCharge: false, netForeign: 20, netBase: 20, taxForeign: 20 * value, taxBase: 20 * value })
      await w.db.salesOrder.update({
        where: { id: w.s.orderId },
        data: { taxForeign: D(6), taxBase: D(6), totalForeign: D(66), totalBase: D(66), discountTaxSplit: [entry(zero.taxRateId!, 0, zeroRate.accountingTaxType!), entry(rate.id, 0.2, rate.accountingTaxType!)] },
      })
      await w.batch()
      await w.ship([5, 5])
      await w.batch()
      await refundOf(w, await w.open('CANCEL', 0, goodwill(20)))
      // The first line's 5 units list at 50 with 20 off: 30 was paid for it, 10 of which the goodwill (half on each line) gave back.
      assert.equal(await refundOf(w, await w.open('RETURN', 5), early), 20)
      const { openReturnCase, approveReturnCase } = await import('@/lib/domain/returns/service')
      const opened = await openReturnCase({ orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: w.lines[1]!, qty: 5 }] }, 'SUPPORT', new Date(), w.db)
      const row = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: opened.id }, select: { id: true } })
      await approveReturnCase(opened.id, { actorId: null, lines: [{ caseLineId: row.id, route: 'RETURN' }] }, new Date(), w.db)
      const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
      const shown = await previewCaseRefund(opened.id, early)
      // The split between the rates moves after the proposal and before the lock, with every total as it was: the old parts must not be booked.
      const { db: appDb } = await import('@/lib/db')
      const original: unknown = appDb.$transaction
      const transaction = appDb.$transaction.bind(appDb) as (...args: unknown[]) => Promise<unknown>
      const split = (first: number) => [{ ...entry(zero.taxRateId!, 0, zeroRate.accountingTaxType!), netForeign: first, netBase: first }, { ...entry(rate.id, 0.2, rate.accountingTaxType!), netForeign: 40 - first, netBase: 40 - first, taxForeign: (40 - first) * 0.2, taxBase: (40 - first) * 0.2 }]
      let calls = 0
      ;(appDb as { $transaction: unknown }).$transaction = async (...args: unknown[]) => {
        const result = await transaction(...args)
        if (++calls === 1) await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { discountTaxSplit: split(25) } })
        return result
      }
      try {
        await assert.rejects(() => w.request(opened.id, early), /changed while the refund was being requested/)
      } finally {
        ;(appDb as { $transaction: unknown }).$transaction = original
      }
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { discountTaxSplit: split(20) } })
      assert.equal(await refundOf(w, opened.id, early), 20)
      assert.equal(shown.totalForeign, 20)
      const refunds = await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId }, orderBy: { createdAt: 'asc' }, select: { totalForeign: true, lines: { select: { totalForeign: true, postedTaxRate: true } } } })
      assert.equal(r2(refunds.reduce((sum, refund) => sum + n(refund.totalForeign), 0)), 60)
      const gross = refunds.flatMap((refund) => refund.lines).reduce((sum, line) => sum + n(line.totalForeign) * (1 + n(line.postedTaxRate)), 0)
      assert.equal(r2(gross), 66, JSON.stringify(refunds.map((refund) => refund.lines.map((line) => [n(line.totalForeign), n(line.postedTaxRate)]))))
      const lastLines = refunds.at(-1)!.lines
      assert.equal(shown.grossForeign, lastLines.reduce((sum, line) => sum + n(line.totalForeign) * (1 + n(line.postedTaxRate)), 0).toFixed(2))
    } finally {
      await w.db.taxRate.update({ where: { id: rate.id }, data: { active: false } })
    }
  })
})

test('goodwill without a line leaves the money of the case\'s own units that are still to come', { skip }, async () => {
  await withCaseRefunds({ lines: [2, 3], layers: [{ wh: 'A', qty: 5, cost: 4 }] }, async (w) => {
    await w.batch()
    await w.ship([2, 3])
    await w.batch()
    const id = await w.open('RETURN', 2, goodwill(30))
    const row = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: id }, select: { id: true } })
    const arrived = (receivedQty: number) => w.db.returnCaseLine.update({ where: { id: row.id }, data: { receivedQty } })
    await arrived(1)
    assert.equal(await refundOf(w, id), 40)
    await arrived(2)
    assert.equal(await refundOf(w, id), 10)
  })
  // Also a unit row left out of the first request.
  await withCaseRefunds({ lines: [2, 3], layers: [{ wh: 'A', qty: 5, cost: 4 }] }, async (w) => {
    await w.batch()
    await w.ship([2, 3])
    await w.batch()
    const id = await w.open('RETURN', 2, goodwill(30))
    const row = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: id }, select: { id: true } })
    await w.db.returnCaseLine.update({ where: { id: row.id }, data: { receivedQty: 2 } })
    assert.equal(await refundOf(w, id, { leaveOut: [`line:${row.id}`] }), 30)
    assert.equal(await refundOf(w, id), 20)
  })
})

test('a withdrawal after an ordinary refund completed the order puts the deferral marks back: the revenue is not deferred twice', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    const caseId = await w.open('CANCEL', 2)
    const { refundId } = await w.request(caseId)
    await w.batch()
    const before = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { revenueDeferredDate: true, revenueDeferredBatchRef: true } })
    assert.ok(before.revenueDeferredDate)
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const made = await createRefund(w.s.orderId, [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'rest', qty: 3, totalBase: 30, totalForeign: 30 }] as never, 'Customer refund', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS } as never)
    assert.equal(made.success, true, made.success ? '' : made.error)
    await w.post()
    assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { revenueDeferredDate: true } })).revenueDeferredDate, null)
    await withdrawRefund(caseId, refundId)
    await w.post()
    assert.deepEqual(await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { revenueDeferredDate: true, revenueDeferredBatchRef: true } }), before)
    const stored = await deferred(w)
    const books = await balances(w)
    assert.equal(books.unearned, -20)
    await w.batch()
    assert.deepEqual([await deferred(w), await balances(w)], [stored, books], 'the next batch adds nothing')
    const service = await import('@/lib/domain/returns/service')
    await service.withdrawReturnCase(caseId, { actorId: null }, new Date(), w.db)
    const { autoAllocateOrder } = await import('@/app/actions/allocation')
    await autoAllocateOrder(w.s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS } as never)
    await assertFinished(w, { sent: 2, kept: 20 }, 'finished')
  })
})

test('own units left with no money stay on the refund as settled at 0, and every row is linked to its own claim', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10 }, async (w) => {
    await w.batch()
    await w.ship([5])
    await w.batch()
    const id = await w.open('RETURN', 2, { amounts: [{ kind: 'SHIPPING', agreedNet: 10 }] })
    // The order's money then comes down to the shipping's 10 alone (as money given back elsewhere would leave it).
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: 10, totalBase: 10 } })
    const caseLine = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: id }, select: { id: true } })
    assert.equal(await refundOf(w, id, early), 10)
    const refund = await w.db.salesOrderRefund.findFirstOrThrow({
      where: { orderId: w.s.orderId, returnCaseId: id },
      select: { id: true, lines: { orderBy: { totalForeign: 'asc' }, select: { lineKind: true, totalForeign: true, returnCaseLineId: true, paidForQty: true } } },
    })
    assert.deepEqual(refund.lines.map((row) => [row.lineKind, n(row.totalForeign), row.returnCaseLineId, n(row.paidForQty)]), [['sale', 0, caseLine.id, 2], ['shipping', 10, null, 0]])
    assert.equal((await w.db.returnCaseAmount.findFirstOrThrow({ where: { caseId: id }, select: { refundId: true } })).refundId, refund.id)
    // Paid and posted with its line of nothing.
    const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
    await markCaseRefundPaid({ caseId: id, refundId: refund.id, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidIn: 'BANK' })
    await w.post()
    assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: refund.id, type: 'CREDIT_NOTE', status: { notIn: ['FAILED', 'CANCELLED'] } } }), 1)
  })
})

test('an order without VAT: the figure shown is the figure the request records, also on half pennies', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    await w.ship([5])
    await w.batch()
    const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
    const { readCaseRefundGross } = await import('@/lib/domain/sales/shop-refund-tasks')
    const ids: string[] = []
    for (let i = 0; i < 2; i += 1) {
      const id = await w.open('CANCEL', 0, goodwill(8))
      await w.stated(id, 8.425)
      ids.push(id)
    }
    const shown: Array<string | null> = []
    const made: string[] = []
    for (const id of ids) {
      shown.push((await previewCaseRefund(id)).grossForeign)
      made.push((await w.request(id)).refundId)
      await w.post()
    }
    const recorded = await readCaseRefundGross(w.db as never, made)
    assert.deepEqual(made.map((id) => recorded.get(id)!.toFixed(2)), ['8.43', '8.42'])
    assert.deepEqual(shown, ['8.43', '8.42'])
  })
})

// UNITS ARE NEVER PAID WITH ANOTHER LINE'S MONEY.

/** Makes the second line's VAT rate 0 % and splits the discount per rate, in proportion to the lines; the first line and the shipping keep the order's own rate. */
async function secondLineUntaxed(w: CaseRefundWorld, money: { nets: [number, number]; discount: number; shipping?: number; vat: number; fx?: number }) {
  const { db, rig } = w
  const D = (value: number) => new rig.Prisma.Decimal(value.toFixed(4))
  const { nets, discount, shipping = 0, vat, fx = 1 } = money
  const suffix = randomUUID().slice(0, 8)
  const zero = await db.taxRate.create({ data: { name: `line zero ${suffix}`, rate: D(0), usedFor: 'SALES', accountingTaxType: `LINE0_${suffix}`, active: true } })
  const first = await db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { taxRateId: true, taxRate: { select: { accountingTaxType: true } } } })
  const cut = r2((discount * nets[0]) / (nets[0] + nets[1]))
  const discounts = [cut, r2(discount - cut)] as const
  for (const [index, id] of w.lines.entries()) {
    const tax = index === 0 ? nets[0] * vat : 0
    await db.salesOrderLine.update({
      where: { id: id! },
      data: { ...(index === 1 ? { taxRateId: zero.id } : {}), totalForeign: D(nets[index]!), totalBase: D(nets[index]! / fx), unitPriceForeign: D(nets[index]! / 5), unitPriceBase: D(nets[index]! / 5 / fx), taxForeign: D(tax), taxBase: D(tax / fx) },
    })
  }
  const net = nets[0] + nets[1] - discount + shipping
  const tax = (nets[0] - discounts[0] + shipping) * vat
  const entry = (taxRateId: string, accountingTaxType: string, rate: number, value: number) =>
    ({ taxRateId, accountingTaxType, reverseCharge: false, rate, netForeign: value, taxForeign: r2(value * rate), netBase: value / fx, taxBase: r2(value * rate) / fx })
  await db.salesOrder.update({
    where: { id: w.s.orderId },
    data: {
      subtotalForeign: D(nets[0] + nets[1]), subtotalBase: D((nets[0] + nets[1]) / fx), taxForeign: D(tax), taxBase: D(tax / fx), totalForeign: D(net + tax), totalBase: D((net + tax) / fx),
      discountTaxSplit: [entry(first.taxRateId!, first.taxRate!.accountingTaxType!, vat, discounts[0]), entry(zero.id, zero.accountingTaxType!, 0, discounts[1])] as never,
    },
  })
  return { paid: [r2(nets[0] - discounts[0]), r2(nets[1] - discounts[1])] as const, gross: net + tax, retire: async () => { await db.taxRate.update({ where: { id: zero.id }, data: { active: false } }) } }
}

/** A case for units of each line and for money, approved. */
async function caseOn(w: CaseRefundWorld, units: number[], amounts?: Array<{ kind: 'GOODWILL' | 'SHIPPING'; agreedNet: number; salesOrderLineId?: string | null }>) {
  const { openReturnCase, approveReturnCase } = await import('@/lib/domain/returns/service')
  const opened = await openReturnCase({
    orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), amounts,
    lines: units.flatMap((qty, index) => (qty > 0 ? [{ salesOrderLineId: w.lines[index]!, qty }] : [])),
  }, 'SUPPORT', new Date(), w.db)
  const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
  await approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'RETURN' as const })) }, new Date(), w.db)
  return opened.id
}

/** Requests, posts and pays a case's refund; says what it came to without VAT. The figure shown first must be the one booked. */
async function paidRefund(w: CaseRefundWorld, caseId: string) {
  const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
  const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
  const shown = await previewCaseRefund(caseId, early)
  const got = await refundOf(w, caseId, early)
  assert.equal(got, r2(shown.totalForeign), 'shown')
  const made = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId, returnCaseId: caseId, deletedAt: null }, select: { id: true } })
  if (got > 0) await markCaseRefundPaid({ caseId, refundId: made.id, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidIn: 'BANK' })
  await w.post()
  return got
}

async function rowTotals(w: CaseRefundWorld) {
  const rows = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, select: { lines: { select: { lineKind: true, totalForeign: true } } } })).flatMap((refund) => refund.lines)
  const of = (kind: string) => r2(rows.filter((row) => row.lineKind === kind).reduce((sum, row) => sum + n(row.totalForeign), 0))
  return { sale: of('sale'), discount: of('discount'), shipping: of('shipping') }
}

// Lines of 50 and 50 with 50 off: 25 was paid for each.
for (const [gift, vat, fx] of [[25, 0, 1], [5, 0, 1], [25, 0.2, 1], [5, 0.2, 1], [25, 0.2, 1.25], [5, 0, 1.25]] as const) {
  test(`goodwill on a line comes off what its units bring, not off the other line's money (${gift}, VAT ${vat}, fx ${fx})`, { skip }, async () => {
    await withCaseRefunds({ ...two, discount: 50, vat, fx, ...(fx === 1 ? {} : { currency: 'EUR' }) }, async (w) => {
      const order = await secondLineUntaxed(w, { nets: [50, 50], discount: 50, vat, fx })
      await w.batch()
      await w.ship([5, 5])
      await w.batch()
      assert.equal(await paidRefund(w, await caseOn(w, [], [{ kind: 'GOODWILL', agreedNet: gift, salesOrderLineId: w.lines[0]! }])), gift)
      assert.equal(await paidRefund(w, await caseOn(w, [5])), 25 - gift)
      assert.equal(await paidRefund(w, await caseOn(w, [0, 5])), 25)
      const all = await refunded(w)
      assert.deepEqual([all.items, all.gross, all.base], [50, r2(order.gross), r2(50 / fx)])
      assert.deepEqual(await rowTotals(w), { sale: 100, discount: -50, shipping: 0 })
      // assertFinished nets a sale of 50 against every credit note.
      await assertFinished(w, { sent: 10, kept: 0, fx }, 'finished')
      await order.retire()
    })
  })
}

// 50 (20 % VAT) and 10 (none), 25 off (20.83 and 4.17), shipping 10 (20 %): 29.17 and 5.83 were paid for the lines.
for (const fx of [1, 1.25]) {
  test(`a small untaxed line beside a taxed one: each pays back what was paid for it (fx ${fx})`, { skip }, async () => {
    await withCaseRefunds({ lines: [5, 5], layers: [{ wh: 'A', qty: 10, cost: 4 }], discount: 25, shipping: 10, vat: 0.2, fx, ...(fx === 1 ? {} : { currency: 'EUR' }) }, async (w) => {
      const order = await secondLineUntaxed(w, { nets: [50, 10], discount: 25, shipping: 10, vat: 0.2, fx })
      await w.batch()
      await w.ship([5, 5])
      await w.batch()
      assert.equal(await paidRefund(w, await caseOn(w, [], [{ kind: 'GOODWILL', agreedNet: 10, salesOrderLineId: w.lines[0]! }])), 10)
      assert.equal(await paidRefund(w, await caseOn(w, [5])), 19.17)
      assert.equal(await paidRefund(w, await caseOn(w, [0, 5])), 5.83)
      assert.equal(await paidRefund(w, await caseOn(w, [], [{ kind: 'SHIPPING', agreedNet: 10 }])), 10)
      const all = await refunded(w)
      assert.deepEqual([all.items, all.shipping, all.gross], [35, 10, r2(order.gross)])
      assert.deepEqual(await rowTotals(w), { sale: 60, discount: -25, shipping: 10 })
      await order.retire()
    })
  })
}

test('an agreed amount refunded beside another line\'s units takes no part of the discount reversed with them', { skip }, async () => {
  // Lines of 50 and 50 with 50 off. One case: 10 agreed for 2 units of the first line, and 2 units of the second (20 less their 10 off).
  await withCaseRefunds({ ...two, discount: 50 }, async (w) => {
    await w.batch()
    await w.ship([5, 5])
    await w.batch()
    const { openReturnCase, approveReturnCase } = await import('@/lib/domain/returns/service')
    const opened = await openReturnCase({ orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), lines: w.lines.map((id) => ({ salesOrderLineId: id!, qty: 2 })) }, 'SUPPORT', new Date(), w.db)
    const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true, salesOrderLineId: true } })
    await approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'RETURN' as const, ...(row.salesOrderLineId === w.lines[0] ? { agreedNet: 10 } : {}) })) }, new Date(), w.db)
    assert.equal(await paidRefund(w, opened.id), 20)
    // 25 was paid for each line: 15 is left of the first and of the second. Goodwill takes 10 of the first's.
    assert.equal(await paidRefund(w, await caseOn(w, [], [{ kind: 'GOODWILL', agreedNet: 10, salesOrderLineId: w.lines[0]! }])), 10)
    assert.equal(await paidRefund(w, await caseOn(w, [3])), 5)
    assert.equal(await paidRefund(w, await caseOn(w, [0, 3])), 15)
    assert.equal((await refunded(w)).items, 50)
  })
})

test('goodwill of 10 or of a penny less gives nearly the same figures', { skip }, async () => {
  // Lines of 10 and 80, 20 off, shipping 10: 3 units of the first and 2 of the second after goodwill on a line or on none.
  for (const line of [null, 0, 1]) {
    const got: number[][] = []
    for (const gift of [10, 9.99]) {
      await withCaseRefunds({ ...two, discount: 20, shipping: 10 }, async (w) => {
        const order = await secondLineUntaxed(w, { nets: [10, 80], discount: 20, shipping: 10, vat: 0 })
        await w.batch()
        await w.ship([5, 5])
        await w.batch()
        // (The first line was paid 7.78: goodwill on it is kept within that.)
        const value = line === 0 ? r2(gift - 4) : gift
        const figures = [await paidRefund(w, await caseOn(w, [], [{ kind: 'GOODWILL', agreedNet: value, salesOrderLineId: line === null ? null : w.lines[line]! }]))]
        figures.push(await paidRefund(w, await caseOn(w, [3])), await paidRefund(w, await caseOn(w, [0, 2])))
        figures.push(await paidRefund(w, await caseOn(w, [2, 3])))
        assert.equal(r2(figures.reduce((sum, figure) => sum + figure, 0)), 70, `line ${line} gift ${gift} ${figures}`)
        assert.deepEqual(await rowTotals(w), { sale: 90, discount: -20, shipping: 0 }, `line ${line} gift ${gift}`)
        got.push(figures)
        await order.retire()
      })
    }
    for (const [index, figure] of got[0]!.entries()) assert.ok(Math.abs(figure - got[1]![index]!) <= 0.021, `line ${line}: ${got.join(' / ')}`)
  }
})

/**
 * Two lines (2 and 3 units) at different VAT rates with an order discount, all sent. Goodwill on a line, units of a line and shipping are
 * claimed one after the other, each paid before the next is opened. Units are paid the least of their price after the discount, what is left
 * for the items and what is left for their line.
 *
 * Goodwill stays within what is left for its line here: a case may state goodwill up to the line's price (before the discount), and it is
 * then paid as stated. Goodwill for no particular line is spread by the lines' prices, not by what was paid for them. Both are older than
 * this rule, which is about units.
 */
async function twoLineHistory(seed: number): Promise<string | null> {
  const r = random(seed)
  const discount = [5, 10, 25][r.int(0, 2)]!
  const shipping = r.chance(0.5) ? 10 : 0
  const fx = r.chance(0.3) ? 1.25 : 1
  const log: string[] = []
  try {
    await withCaseRefunds({ lines: [2, 3], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }], discount, shipping, vat: 0.2, fx, ...(fx === 1 ? {} : { currency: 'EUR' }) }, async (w) => {
      const D = (value: number) => new w.rig.Prisma.Decimal(value.toFixed(4))
      // secondLineUntaxed prices lines of 5: put the units' own prices back.
      const order = await secondLineUntaxed(w, { nets: [20, 30], discount, shipping, vat: 0.2, fx })
      for (const id of w.lines) await w.db.salesOrderLine.update({ where: { id: id! }, data: { unitPriceForeign: D(10), unitPriceBase: D(10 / fx) } })
      await w.batch()
      await w.ship([2, 3])
      await w.batch()
      const units = [2, 3]
      const price = [order.paid[0] / 2, order.paid[1] / 3]
      const room: number[] = [...order.paid]
      let shippingLeft = shipping
      let items = r2(50 - discount)
      for (let attempt = 0; attempt < 8 && (items > 0.005 || shippingLeft > 0); attempt++) {
        const line = r.int(0, 1)
        const roll = r.int(1, 10)
        if (roll <= 3 && room[line]! >= 1 && items >= 1) {
          const value = r.int(1, Math.floor(Math.min(room[line]!, items)))
          log.push(`goodwill ${value} on line ${line}`)
          let caseId: string
          try {
            caseId = await caseOn(w, [], [{ kind: 'GOODWILL', agreedNet: value, salesOrderLineId: w.lines[line]! }])
          } catch (error) {
            log.push(`refused ${(error as Error).message.slice(0, 80)}`)
            continue
          }
          assert.equal(await paidRefund(w, caseId), value)
          room[line] = r2(room[line]! - value)
          items = r2(items - value)
        } else if (roll === 4 && shippingLeft > 0) {
          log.push('shipping')
          assert.equal(await paidRefund(w, await caseOn(w, [], [{ kind: 'SHIPPING', agreedNet: shippingLeft }])), shippingLeft)
          shippingLeft = 0
        } else if (units[line]! > 0 && room[line]! > 0.005) {
          // (Returned units of a line with no money left have nothing to be paid with: no refund is requested for them.)
          const qty = r.int(1, units[line]!)
          const expected = Math.max(0, Math.min(price[line]! * qty, room[line]!, items))
          log.push(`units ${qty} of line ${line}: ${r2(expected)}`)
          const got = await paidRefund(w, await caseOn(w, line === 0 ? [qty] : [0, qty]))
          assert.ok(Math.abs(got - expected) <= 0.011, `paid ${got}, expected ${expected}`)
          units[line] = units[line]! - qty
          room[line] = r2(room[line]! - got)
          items = r2(items - got)
        }
        assert.ok(room.every((left) => left >= -0.011), `a line got back more than was paid for it: ${room}`)
        const sofar = await refunded(w)
        assert.ok(sofar.items <= 50 - discount + 0.005, `items ${sofar.items}`)
        assert.ok(sofar.gross <= order.gross + 0.02, `gross ${sofar.gross} of ${order.gross}`)
        const rows = await rowTotals(w)
        assert.ok(rows.sale <= 50.0001 && -rows.discount <= discount + 0.0001 && r2(rows.sale + rows.discount) === sofar.items, JSON.stringify(rows))
      }
      // A case cannot be opened on an order with nothing left to refund.
      for (const line of [0, 1]) if (units[line]! > 0 && room[line]! > 0.005 && (items > 0.005 || shippingLeft > 0)) {
        const got = await paidRefund(w, await caseOn(w, line === 0 ? [units[0]!] : [0, units[1]!]))
        items = r2(items - got)
        room[line] = r2(room[line]! - got)
        units[line] = 0
      }
      assert.ok(room.every((left) => Math.abs(left) <= 0.011) && Math.abs(items) <= 0.011, `left over: lines ${room}, items ${items}`)
      const rows = await rowTotals(w)
      if (units.every((left) => left === 0)) assert.deepEqual([rows.sale, rows.discount], [50, -discount], 'everything back')
      await order.retire()
    })
    return null
  } catch (error) {
    return `seed ${seed} [discount ${discount} shipping ${shipping} fx ${fx}] ${log.join(' | ')}: ${(error as Error).message.slice(0, 600)}`
  }
}

test('random claims on two lines at different VAT rates: no line gets back more than was paid for it, nor the order more VAT included', { skip, timeout: 3_600_000 }, async () => {
  const [from, to] = process.env.RETURN_MONEY_SEEDS ? process.env.RETURN_MONEY_SEEDS.split('-').map(Number) : [1, 12]
  const failures: string[] = []
  for (let seed = from!; seed <= (to ?? from)!; seed++) {
    const failure = await twoLineHistory(seed)
    if (failure) failures.push(failure)
  }
  assert.deepEqual(failures, [])
})
