import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assert, assertBooks, r2, stockActor, supportActor, withWorld, type Layer } from './return-case-goods-in-fixtures'

/**
 * Random histories of one order with a return case: dispatches, nightly batches, bookings (stock and scrap), bookings
 * taken back, never arrived, refunds with no goods, old-route refunds that restock and returns-inbox parcels, in any
 * order. What is expected is kept in a model of single units, built from the dispatch records alone.
 *
 * A few fixed seeds by default; RETURN_CASE_SEEDS=from-to runs a range. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
test.after(async () => { if (!skip) await (await import('@/lib/db')).db.$disconnect() })

const [from, to] = (process.env.RETURN_CASE_SEEDS ?? '1-10').split('-').map(Number) as [number, number]

function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** One dispatched unit of one (order line, component): its cost, and what brought it back. */
type Unit = { cost: number; gone: null | 'stock' | 'scrap' | 'old' }

const stats = { bookings: 0, refusedBookings: 0, undone: 0, neverArrived: 0, oldRefunds: 0, refusedOld: 0, parcels: 0, cashRefunds: 0 }

async function history(seed: number) {
  const r = rng(seed)
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
  const lines = r() < 0.6 ? [int(2, 5)] : [int(1, 3), int(1, 4)]
  if (lines[0] === lines[1]) lines.pop()
  const total = lines.reduce((a, b) => a + b, 0)
  const kit = r() < 0.25
  const parcels = r() < 0.35
  const layers: Layer[] = []
  const shape = r()
  if (shape < 0.3 || total < 2) layers.push({ wh: 'A', qty: total, cost: 4 })
  else {
    const k = int(1, total - 1)
    layers.push({ wh: 'A', qty: k, cost: 4 }, { wh: shape > 0.65 ? 'B' : 'A', qty: total - k, cost: 6 })
  }
  const log: string[] = []
  const label = () => `seed ${seed} lines ${lines} kit ${kit} parcels ${parcels} ${JSON.stringify(layers)} :: ${log.join(' > ')}`

  try {
    await withWorld({ lines, layers, kit, caseKind: 'unknown' }, async (w) => {
      const parts = w.s.parts
      const refunded = lines.map(() => 0)
      const units = new Map<string, Unit[]>()
      const key = (line: number, part: number) => `${line}|${part}`
      /** Units of parcels per part: the old route names no order line. */
      const parcelUnits = parts.map(() => 0)
      const receipts: Array<{ id: string; taken: Unit[]; line: number }> = []

      /** The refund's reservation release, and its queued copy, which the drain would otherwise still owe. */
      const releaseAll = async () => {
        await w.s.release()
        await w.db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: w.s.orderId } } })
      }

      const readSent = async () => {
        const shipments = await w.db.shipment.findMany({ where: { orderId: w.s.orderId, status: 'SHIPPED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { lines: true } })
        for (const [line, lineId] of w.lines.entries()) {
          for (const [n, part] of parts.entries()) {
            const sent = shipments.flatMap((row) => row.lines).filter((row) => row.lineId === lineId && row.productId === part.productId)
              .flatMap((row) => ((row.costLayerSnapshot ?? []) as Array<{ qty: string; unitCostBase: string }>).flatMap((entry) => Array.from({ length: Number(entry.qty) }, () => Number(entry.unitCostBase))))
            const list = units.get(key(line, n)) ?? []
            for (const cost of sent.slice(list.length)) list.push({ cost, gone: null })
            units.set(key(line, n), list)
          }
        }
      }
      const free = (line: number, n: number) => (units.get(key(line, n)) ?? []).filter((unit) => unit.gone === null)
      const productFree = (n: number) => lines.reduce((sum, _, line) => sum + free(line, n).length, 0) - parcelUnits[n]!
      const bookable = (line: number, n: number) => Math.max(0, Math.min(free(line, n).length, productFree(n)))

      const bookPart = async (line: number, n: number, qty: number, scrap: boolean) => {
        const before = await w.books()
        const expected = bookable(line, n)
        let result
        try {
          ;[result] = await w.book(line, qty, { part: n, to: scrap ? 'SCRAP' : 'returns' })
        } catch (error) {
          assert.equal((error as { code?: string }).code, 'more_than_dispatched', (error as Error).message)
          assert.ok(qty > expected, `refused ${qty} of ${expected} bookable`)
          stats.refusedBookings++
          return
        }
        stats.bookings++
        assert.ok(qty <= expected, `booked ${qty}, only ${expected} bookable`)
        const taken = free(line, n).slice(0, qty)
        const value = r2(taken.reduce((sum, unit) => sum + unit.cost, 0))
        for (const unit of taken) unit.gone = scrap ? 'scrap' : 'stock'
        receipts.push({ id: result!.receiptId, taken, line })
        const after = await w.books()
        const moved = scrap ? 0 : value
        // With parcels in the history, which unit the old route took is not on record: only the identities below hold.
        if (!parcels) assert.equal(Number(result!.value), moved, 'the value of the booked units')
        const change = Number(result!.value)
        assert.deepEqual(
          [r2(after.inventory - before.inventory), r2(before.cogs - after.cogs), after.allocated, after.unearned, after.sales],
          [change, change, before.allocated, before.unearned, before.sales],
          'a booking moves only Inventory and COGS',
        )
      }

      if (r() < 0.9) { await w.batch(); log.push('batch') }
      // Most histories start with goods already out: all of them, or part of each line.
      if (r() < 0.85) {
        const send = r() < 0.6 ? lines : lines.map((qty) => int(1, qty))
        await w.ship(send)
        log.push(`ship ${send}`)
        if (r() < 0.6) { await w.batch(); log.push('batch') }
      }
      for (let step = 0, steps = int(4, 14); step < steps; step++) {
        const p = r()
        const line = int(0, lines.length - 1)
        const n = int(0, parts.length - 1)
        await readSent()
        if (p < 0.12) {
          const send = lines.map((qty) => int(0, qty))
          if (send.some((qty) => qty > 0) && (await w.db.orderAllocation.count({ where: { orderId: w.s.orderId } })) > 0) {
            try { await w.ship(send); log.push(`ship ${send}`) } catch (error) { if (!/already covered by active/.test((error as Error).message)) throw error }
          }
        } else if (p < 0.22) {
          await w.batch(); log.push('batch')
        } else if (p < 0.57) {
          const sent = (units.get(key(line, n)) ?? []).length
          if (sent === 0) continue
          const qty = int(1, sent)
          const scrap = r() < 0.2
          log.push(`book l${line} p${n} ${qty}${scrap ? ' scrap' : ''}`)
          await bookPart(line, n, qty, scrap)
        } else if (p < 0.7) {
          if (receipts.length === 0) continue
          const [receipt] = receipts.splice(int(0, receipts.length - 1), 1)
          log.push(`undo l${receipt!.line} ${receipt!.taken.length}`)
          await w.goodsIn.reverseReturnReceipt({ receiptId: receipt!.id, requestId: randomUUID(), actor: stockActor })
          for (const unit of receipt!.taken) unit.gone = null
          stats.undone++
        } else if (p < 0.76) {
          // Money only: cancels units still to send first. No goods, no stock.
          const room = lines[line]! - refunded[line]!
          if (room === 0) continue
          const qty = int(1, room)
          const result = await w.s.request(qty, { noWarehouse: true, inIms: true, lines: [{ lineId: w.lines[line]!, qty }] })
          if (result.success) { log.push(`refund l${line} ${qty}`); refunded[line]! += qty; stats.cashRefunds++; await w.s.queueReversals(result.accountingSyncs); await w.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } }); await releaseAll() }
        } else if (p < 0.9) {
          // An old-route refund that takes goods back, of units that have all left.
          const whole = Math.floor(Math.min(...parts.map((part, i) => free(line, i).length / part.factor)))
          const qty = Math.min(int(1, 3), whole, lines[line]! - refunded[line]!)
          if (qty <= 0 || parcels) continue
          const booked = (await w.db.returnCaseReceipt.count({ where: { reversedAt: null, caseLine: { salesOrderLineId: w.lines[line]!, returnCase: { orderId: w.s.orderId } } } })) > 0
          const result = await w.s.request(qty, { inIms: true, lines: [{ lineId: w.lines[line]!, qty }] })
          log.push(`oldRefund l${line} ${qty}${result.success ? '' : ' refused'}`)
          if (booked) { assert.equal(result.success, false, 'a restock after a booking on the line'); stats.refusedOld++; continue }
          if (!result.success) { assert.match(result.error, /retried|exceed|refundable/i); continue }
          refunded[line]! += qty
          stats.oldRefunds++
          await w.s.queueReversals(result.accountingSyncs)
          await w.db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
          await releaseAll()
          // Which of the line's units it took is what its own restock says.
          const movementIds = (await w.db.stockMovement.findMany({ where: { referenceType: 'SalesOrderRefund', referenceId: result.createdRefund.id }, select: { id: true } })).map((row) => row.id)
          for (const [i, part] of parts.entries()) {
            const restocked = await w.db.costLayer.findMany({
              where: { productId: part.productId, returnMovementId: { in: movementIds } },
              select: { receivedQty: true, unitCostBase: true },
            })
            assert.equal(restocked.reduce((sum, layer) => sum + Number(layer.receivedQty), 0), qty * part.factor, 'the old refund restocked what left')
            for (const layer of restocked) {
              for (let unit = 0; unit < Number(layer.receivedQty); unit++) {
                const match = free(line, i).find((entry) => entry.cost === Number(layer.unitCostBase))
                assert.ok(match, `the old refund brought back a unit at ${layer.unitCostBase} that is not out`)
                match!.gone = 'old'
              }
            }
          }
        } else if (p < 0.93 && parcels) {
          // A parcel the warehouse reports, one line unit: it names no order line.
          if (parts.some((part, i) => productFree(i) < part.factor)) continue
          const productIds = parts.map((part) => part.productId)
          const onHand = async () => Promise.all(productIds.map(async (productId) =>
            (await w.db.stockLevel.findMany({ where: { productId }, select: { quantity: true } })).reduce((sum, level) => sum + Number(level.quantity), 0)))
          const onCase = await Promise.all(productIds.map((productId) =>
            w.db.returnCaseReceipt.count({ where: { reversedAt: null, productId, caseLine: { returnCase: { orderId: w.s.orderId } } } })))
          const before = await onHand()
          let refused = false
          try { await w.s.arrive(1) } catch (error) {
            assert.ok(onCase.some((count) => count > 0), (error as Error).message)
            refused = true
          }
          // Each component is a row of its own. A component booked on the case must not be restocked a second time.
          const restocked = (await onHand()).map((qty, i) => qty - before[i]!)
          restocked.forEach((qty, i) => {
            if (onCase[i]! > 0) assert.equal(qty, 0, 'a parcel was restocked beside a case booking')
            parcelUnits[i]! += qty
          })
          log.push(`parcel ${restocked}${refused ? ' refused' : ''}`)
          stats.parcels++
        } else {
          // Never arrived: a record only.
          const before = await w.books()
          try {
            const decided = await w.db.returnCase.count({ where: { orderId: w.s.orderId, decidedAt: { not: null } } })
            if (!decided) { await w.approve(); log.push('approve') }
            const [caseLine] = await w.db.returnCaseLine.findMany({ where: { salesOrderLineId: w.lines[line]!, returnCase: { orderId: w.s.orderId } }, select: { id: true } })
            if (!caseLine) continue
            await w.goodsIn.markNotArrived({ caseLineId: caseLine.id, qty: 1, reason: 'lost', requestId: randomUUID(), actor: supportActor })
            log.push(`neverArrived l${line}`)
            stats.neverArrived++
          } catch (error) {
            assert.ok((error as { code?: string }).code, (error as Error).message)
          }
          assert.deepEqual(await w.books(), before, 'never arrived posts and moves nothing')
        }
      }

      const books = await w.finish()
      await readSent()
      assertBooks(books, { unrefundedRestock: true, label: label() })
      // Stock: what was never sent, plus what came back into a warehouse.
      for (const [n, part] of parts.entries()) {
        const sent = lines.reduce((sum, _, line) => sum + units.get(key(line, n))!.length, 0)
        const back = lines.reduce((sum, _, line) => sum + units.get(key(line, n))!.filter((unit) => unit.gone === 'stock' || unit.gone === 'old').length, 0) + parcelUnits[n]!
        const levels = await w.db.stockLevel.findMany({ where: { productId: part.productId }, select: { quantity: true } })
        assert.equal(levels.reduce((sum, level) => sum + Number(level.quantity), 0), total * part.factor - sent + back, `${label()} units on hand`)
        assert.ok(back <= sent, `${label()} more came back than left`)
      }
      if (!parcels) {
        const cogs = [...units.values()].flat().filter((unit) => unit.gone === null || unit.gone === 'scrap').reduce((sum, unit) => sum + unit.cost, 0)
        assert.ok(Math.abs(books.cogs - cogs) <= 0.02, `${label()} COGS ${books.cogs}, expected ${r2(cogs)}`)
      }
    })
  } catch (error) {
    throw new Error(`${label()}\n${(error as Error).stack}`)
  }
}

test(`random histories of goods-in, seeds ${from}-${to}`, { skip, timeout: 3_600_000 }, async () => {
  const failures: string[] = []
  for (let seed = from; seed <= to; seed++) {
    try { await history(seed) } catch (error) { failures.push((error as Error).message.slice(0, 1500)) }
  }
  console.log(`histories ${to - from + 1}, failed ${failures.length}, ${JSON.stringify(stats)}`)
  assert.deepEqual(failures.slice(0, 8), [], `${failures.length} histories failed`)
})
