import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Prisma, PurchaseOrderStatus } from '@/app/generated/prisma/client'
import {
  purchaseOrderLineRemainder,
  purchaseOrderLineRemainderNumber,
  resolvePurchaseOrderLineLandedQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { loadReorderChartSources, type ReplenishmentReportClient } from '@/lib/domain/inventory/replenishment-reports'
import { getOpenPurchaseOrdersReport, type PurchasingAnalyticsClient } from '@/lib/domain/purchasing/purchasing-analytics'
import { decidePeg } from '@/lib/domain/sales/peg-service'

/**
 * Each reader that moved to the shared rule, old expression against new over randomised PO lines: ordered
 * only, part received, over-received, returned, booked in by the warehouse stock sync (several goods-in
 * notices on one line, some absorbed by a later receipt), cancelled and closed orders.
 *
 * Every reader gives the same answer as before EXCEPT the open-PO report and the reorder report, which now
 * ignore supplier returns and count sync-booked units as arrived.
 */

const D = (value: number | string) => new Prisma.Decimal(value)
const ZERO = D(0)
const EPS = D('0.0001')
const NO_REPLACEMENT = { qtyReopened: ZERO, qtyReplaced: ZERO, qtyClosedShort: ZERO, qtyClosedBilled: ZERO }
const max0 = (value: Prisma.Decimal) => Prisma.Decimal.max(ZERO, value)

function prng(seed: number) {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}

type Line = {
  id: string
  qty: Prisma.Decimal
  qtyReceived: Prisma.Decimal
  qtyReturned: Prisma.Decimal
  status: PurchaseOrderStatus
  asn: Array<{ sourceLineId: string; qtyAccountedViaSnapshot: Prisma.Decimal; qtyAccountedViaReceipt: Prisma.Decimal }>
}

const INCOMING: PurchaseOrderStatus[] = ['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED']

function lines(seed: number, count: number, statuses: PurchaseOrderStatus[]): Line[] {
  const rnd = prng(seed)
  const int = (n: number) => Math.floor(rnd() * n)
  // Whole units mostly, with 4dp fractions mixed in.
  const q = (n: number) => (rnd() < 0.8 ? D(int(n)) : D(int(n * 10000)).div(10000))
  return Array.from({ length: count }, (_, index) => {
    const id = `line-${index}`
    const qty = q(20).add(1)
    const shape = int(4)
    const qtyReceived = shape === 0 ? ZERO : shape === 1 ? qty : shape === 2 ? qty.add(q(3)) : Prisma.Decimal.min(qty, q(20))
    const qtyReturned = rnd() < 0.4 ? Prisma.Decimal.min(qtyReceived, q(5)) : ZERO
    const asn = Array.from({ length: rnd() < 0.5 ? int(3) + 1 : 0 }, () => {
      const snapshot = q(8)
      return { sourceLineId: id, qtyAccountedViaSnapshot: snapshot, qtyAccountedViaReceipt: rnd() < 0.5 ? ZERO : Prisma.Decimal.min(snapshot, q(8)) }
    })
    return { id, qty, qtyReceived, qtyReturned, status: statuses[int(statuses.length)]!, asn }
  })
}

const landedOf = (line: Line) => resolvePurchaseOrderLineLandedQty({ poLineId: line.id, qtyReceived: line.qtyReceived, wmsAsnLines: line.asn })

const ALL_STATUSES: PurchaseOrderStatus[] = [...INCOMING, 'CANCELLED', 'CLOSED', 'RECEIVED', 'PARTIALLY_RETURNED']

test('pegging, back-in-stock, close-short, edit plan, return status and floored credit give the same answers as before', () => {
  const rnd = prng(7)
  const sample = lines(1, 5000, ALL_STATUSES)
  const seen = { partial: 0, over: 0, returned: 0, syncBooked: 0, severalAsns: 0, cancelledOrClosed: 0 }
  for (const line of sample) {
    const landed = landedOf(line).qty
    const landedNumber = landed.toNumber()
    if (landed.gt(0) && landed.lt(line.qty)) seen.partial++
    if (landed.gt(line.qty)) seen.over++
    if (line.qtyReturned.gt(0)) seen.returned++
    if (landedOf(line).fromUnabsorbedWmsSnapshot.gt(0)) seen.syncBooked++
    if (line.asn.length > 1) seen.severalAsns++
    if (line.status === 'CANCELLED' || line.status === 'CLOSED') seen.cancelledOrClosed++
    const remainder = purchaseOrderLineRemainder({ qty: line.qty, ...NO_REPLACEMENT }, landed).ordinarySigned
    const proposed = D(Math.floor(rnd() * 25))
    const committed = D(Math.floor(rnd() * 5))

    // peg candidates and decidePeg: max(0, qty - landed)
    assert.equal(max0(remainder).toString(), max0(line.qty.sub(landed)).toString())
    // peg evaluation: "has the line fully landed?"
    assert.equal(remainder.lte(EPS), landed.gte(line.qty.sub(EPS)))
    // peg survival across an edit: room = max(0, new qty - landed - committed)
    assert.equal(
      max0(purchaseOrderLineRemainder({ qty: proposed, ...NO_REPLACEMENT }, landed).ordinarySigned.sub(committed)).toString(),
      max0(proposed.sub(landed).sub(committed)).toString(),
    )
    // back-in-stock date: signed remainder
    assert.equal(remainder.toString(), line.qty.sub(landed).toString())
    // floored landed credit: the part still to come
    const received = Prisma.Decimal.min(landed, line.qty)
    assert.equal(purchaseOrderLineRemainder({ qty: line.qty, ...NO_REPLACEMENT }, received).ordinarySigned.toString(), line.qty.sub(received).toString())
    // close-short dropped quantity, edit plan and return status: the plain-number form is bit-identical
    const number = purchaseOrderLineRemainderNumber({ qty: Number(line.qty), qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0 }, landedNumber).ordinarySigned
    assert.equal(Math.max(0, number), Math.max(0, Number(line.qty) - landedNumber))
    assert.equal(number > 0.0001, Number(line.qty) - landedNumber > 0.0001)
  }
  for (const [shape, count] of Object.entries(seen)) assert.ok(count > 100, `${shape} is covered (${count})`)
})

test('decidePeg gives the same decision as before', () => {
  const rnd = prng(11)
  for (const line of lines(2, 2000, INCOMING)) {
    const landed = new Prisma.Decimal(landedOf(line).qty)
    const qty = D(Math.floor(rnd() * 12))
    const other = D(Math.floor(rnd() * 4))
    const decision = decidePeg({
      qty, salesLineQty: D(1000), salesLineRefundedQty: ZERO, salesLineAllocated: ZERO, salesLineOtherPegRemaining: ZERO,
      purchaseLineQty: line.qty, purchaseLineLanded: landed, purchaseLineReopened: ZERO, purchaseLineReplaced: ZERO, purchaseLineClosedShort: ZERO, purchaseLineClosedBilled: ZERO, purchaseLineOtherPegRemaining: other,
    })
    const available = max0(max0(line.qty.sub(landed)).sub(other))
    assert.equal(decision.ok, qty.gt(0) && !qty.gt(available.add(EPS)))
  }
})

/** Lines for the two reports: one order per status, several lines per order, one product. */
function reportSample(seed: number) {
  return lines(seed, 40, INCOMING).map((line, index) => ({ ...line, eta: new Date(Date.UTC(2026, 6, 1 + (index % 20))) }))
}
const closedOf = (line: Line & { closed?: Prisma.Decimal }) => line.closed ?? ZERO
const before = (line: Line) => max0(line.qty.sub(line.qtyReceived).sub(line.qtyReturned))
const after = (line: Line) => max0(line.qty.sub(landedOf(line).qty))
const unaffected = (line: Line) => line.qtyReturned.isZero() && landedOf(line).fromUnabsorbedWmsSnapshot.isZero()

async function reorderInbound(sample: ReturnType<typeof reportSample>): Promise<string> {
  const empty = { findMany: async () => [] }
  const client = {
    product: empty, stockLevel: empty, stockMovement: empty,
    purchaseOrderLine: {
      findMany: async () => sample.map((line) => ({
        id: line.id, productId: 'product-1', qty: line.qty, qtyReceived: line.qtyReceived, qtyReturned: line.qtyReturned, qtyClosedShort: closedOf(line), qtyClosedBilled: ZERO, expectedDelivery: line.eta,
        po: { status: line.status, supplierId: 'supplier-1', expectedDelivery: null, destinationWarehouseId: 'wh-1', supplier: { name: 'S' } },
      })),
    },
    wmsAsnLineMap: { findMany: async () => sample.flatMap((line) => line.asn) },
    purchaseReceipt: empty, salesOrderLine: empty, orderAllocation: empty, shipmentLine: empty, salesOrderRefundLine: empty, productionOrder: empty, bomItem: empty,
  } as unknown as ReplenishmentReportClient
  const sources = await loadReorderChartSources({}, 'product-1', 30, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  return sources.arrivals.reduce((sum, arrival) => sum.add(arrival.qty as Prisma.Decimal), ZERO).toString()
}

async function openPoReport(sample: ReturnType<typeof reportSample>) {
  const unused = { findMany: async () => [] }
  const client: PurchasingAnalyticsClient = {
    purchaseOrderLine: unused, purchaseReceipt: unused, purchaseReturnLine: unused, supplierProduct: unused, costLayer: unused,
    wmsAsnLineMap: { findMany: async () => sample.flatMap((line) => line.asn) },
    purchaseOrder: {
      findMany: async () => sample.map((line, index) => ({
        id: `po-${index}`, reference: `PO-${index}`, status: line.status, poSentAt: null, expectedDelivery: null, createdAt: new Date('2026-05-01T00:00:00.000Z'),
        supplierId: 'supplier-1', supplier: { name: 'S' },
        lines: [{ id: line.id, qty: line.qty, qtyReceived: line.qtyReceived, qtyReturned: line.qtyReturned, qtyClosedShort: closedOf(line), qtyClosedBilled: ZERO, unitCostBase: D(2), expectedDelivery: line.eta }],
      })),
    },
  }
  const report = await getOpenPurchaseOrdersReport({}, { paginate: false, deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })
  return new Map(report.rows.map((row) => [row.poId, row.outstandingQty]))
}

test('the two reports change only on returned and sync-booked lines, and by the shared rule', async () => {
  let changed = 0
  for (let seed = 100; seed < 140; seed++) {
    const sample = reportSample(seed)
    for (const line of sample) {
      if (unaffected(line)) assert.equal(after(line).toString(), before(line).toString())
      else if (!after(line).equals(before(line))) changed++
    }
    const sum = (rule: (line: Line) => Prisma.Decimal, set: Line[]) => set.reduce((total, line) => total.add(rule(line)), ZERO).toString()
    assert.equal(await reorderInbound(sample), sum(after, sample))
    const untouched = sample.filter(unaffected).map((line) => ({ ...line, asn: [] }))
    assert.equal(await reorderInbound(untouched as never), sum(before, untouched), 'no change without returns or sync-booked units')
    const rows = await openPoReport(sample)
    sample.forEach((line, index) => {
      assert.equal(D(rows.get(`po-${index}`) ?? 0).toString(), after(line).toString(), `seed ${seed} line ${index}`)
    })
  }
  assert.ok(changed > 100, `the changed cases are covered (${changed})`)
})

/** The numbers an operator sees, before and after. */
const example = (patch: Partial<Line>): ReturnType<typeof reportSample> => [{
  id: 'line-1', qty: D(10), qtyReceived: ZERO, qtyReturned: ZERO, status: 'PARTIALLY_RECEIVED', asn: [], eta: new Date('2026-07-01T00:00:00.000Z'), ...patch,
}]
const synced = { sourceLineId: 'line-1', qtyAccountedViaSnapshot: D(4), qtyAccountedViaReceipt: ZERO }

test('a returned unit no longer lowers what is still to come (10 ordered, 4 received, 1 returned: was 5, now 6)', async () => {
  const sample = example({ qtyReceived: D(4), qtyReturned: D(1) })
  assert.equal(before(sample[0]!).toString(), '5')
  assert.equal(await reorderInbound(sample), '6')
  assert.equal((await openPoReport(sample)).get('po-0'), '6')
})

test('units the warehouse sync booked in are no longer still to come (10 ordered, 4 synced: was 10, now 6)', async () => {
  const sample = example({ asn: [synced] })
  assert.equal(before(sample[0]!).toString(), '10')
  assert.equal(await reorderInbound(sample), '6')
  assert.equal((await openPoReport(sample)).get('po-0'), '6')
})

test('an order the sync filled completely leaves both reports (10 ordered, 10 synced: was 10, now none)', async () => {
  const sample = example({ asn: [{ ...synced, qtyAccountedViaSnapshot: D(10) }] })
  assert.equal(await reorderInbound(sample), '0')
  assert.equal((await openPoReport(sample)).size, 0)
})

test('units closed as missing are no longer still to come, in the two reports and in pegging', async () => {
  const rnd = prng(23)
  let lowered = 0
  for (let seed = 200; seed < 220; seed++) {
    const sample = reportSample(seed).map((line) => ({ ...line, closed: D(Math.floor(rnd() * (line.qty.floor().toNumber() + 1))) }))
    const expected = (line: (typeof sample)[number]) => max0(line.qty.sub(line.closed).sub(landedOf(line).qty))
    lowered += sample.filter((line) => expected(line).lt(after(line))).length
    assert.equal(await reorderInbound(sample), sample.reduce((total, line) => total.add(expected(line)), ZERO).toString())
    const rows = await openPoReport(sample)
    sample.forEach((line, index) => assert.equal(D(rows.get(`po-${index}`) ?? 0).toString(), expected(line).toString(), `seed ${seed} line ${index}`))
    for (const line of sample) {
      const decision = decidePeg({
        qty: D(1), salesLineQty: D(1000), salesLineRefundedQty: ZERO, salesLineAllocated: ZERO, salesLineOtherPegRemaining: ZERO,
        purchaseLineQty: line.qty, purchaseLineLanded: landedOf(line).qty, purchaseLineReopened: ZERO, purchaseLineReplaced: ZERO,
        purchaseLineClosedShort: line.closed, purchaseLineClosedBilled: ZERO, purchaseLineOtherPegRemaining: ZERO,
      })
      assert.equal(decision.ok, !D(1).gt(expected(line).add(EPS)))
    }
  }
  assert.ok(lowered > 100, `the closed cases are covered (${lowered})`)
})
