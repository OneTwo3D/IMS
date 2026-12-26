import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { accountingSettings, openShopRefundRig, shopRefundScenario, BATCH_TYPES, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A shop order with several lines, cost layers of different costs in two warehouses and a return case on it, driven
 * through the app's own dispatch, daily batch, refund, returns-inbox and goods-in code. The caller imports
 * './scratch-database-setup' first. Price 10 a unit; a kit line is two components (factor 1 at half the unit cost,
 * factor 2 at a quarter each).
 */
export type Layer = { wh: 'A' | 'B'; qty: number; cost: number }
export type WorldOptions = {
  lines: number[]
  layers: Layer[]
  kit?: boolean
  transit?: boolean
  /** How the case is made: `unknown` (undecided, goods first), `approved` (every line approved as a return after dispatch), or none. */
  caseKind?: 'unknown' | 'none'
}

export const r2 = (value: number) => Math.round(value * 100) / 100
const actor = { userId: null, checkedPermission: 'purchasing.receive' as const }
export const stockActor = { userId: null, checkedPermission: 'stock_control.adjust' as const }
export const supportActor = { userId: null, checkedPermission: 'sales.process' as const }
type JournalLine = { accountCode: string; debit?: number; credit?: number }

export async function openGoodsInWorld(options: WorldOptions) {
  const rig = await openShopRefundRig()
  const [goodsIn, service, { RETURN_CASES_SWITCH_KEY }] = await Promise.all([
    import('@/lib/domain/returns/goods-in'),
    import('@/lib/domain/returns/service'),
    import('@/lib/domain/returns/switch'),
  ])
  const s: ShopRefundScenario = await shopRefundScenario(rig, { lines: options.lines, stock: 0, kit: options.kit, transit: options.transit })
  const { db } = s
  const D = (value: number) => new rig.Prisma.Decimal(String(value))
  await db.setting.upsert({ where: { key: RETURN_CASES_SWITCH_KEY }, create: { key: RETURN_CASES_SWITCH_KEY, value: 'true' }, update: { value: 'true' } })
  const suffix = randomUUID().slice(0, 8)
  const second = await db.warehouse.create({ data: { code: `SB${suffix}`, name: `second ${suffix}`, availableForSale: true }, select: { id: true } })
  const warehouses = { A: s.mainId, B: second.id, returns: s.returnsId }

  let at = Date.now() - 86_400_000 * 10
  for (const layer of options.layers) {
    for (const part of s.parts) {
      const qty = D(layer.qty * part.factor)
      const where = { productId_warehouseId: { productId: part.productId, warehouseId: warehouses[layer.wh] } }
      await db.costLayer.create({ data: { productId: part.productId, warehouseId: warehouses[layer.wh], receivedQty: qty, remainingQty: qty, unitCostBase: D((layer.cost * part.unitCost) / 4), receivedAt: new Date((at += 60_000)) } })
      await db.stockLevel.upsert({ where, create: { productId: part.productId, warehouseId: warehouses[layer.wh], quantity: qty, reservedQty: D(0) }, update: { quantity: { increment: qty } } })
    }
  }
  // Keep the caller's line order (the fixture sorts by random id).
  const free = await db.salesOrderLine.findMany({ where: { orderId: s.orderId }, select: { id: true, qty: true } })
  const lines = options.lines.map((qty) => free.splice(free.findIndex((row) => Number(row.qty) === qty), 1)[0]!.id)
  await s.allocate()

  let caseId = ''
  const caseLines: string[] = []
  const openCase = async (kind: 'UNKNOWN' | 'RETURN', qty: number[] = options.lines) => {
    const opened = await service.openReturnCase(
      { orderId: s.orderId, kind, idempotencyKey: randomUUID(), lines: qty.flatMap((units, i) => (units > 0 ? [{ salesOrderLineId: lines[i]!, qty: units }] : [])) },
      'SUPPORT', new Date(),
    )
    caseId = opened.id
    const rows = await db.returnCaseLine.findMany({ where: { caseId }, select: { id: true, salesOrderLineId: true } })
    lines.forEach((lineId, i) => { caseLines[i] = rows.find((row) => row.salesOrderLineId === lineId)?.id ?? '' })
    return opened
  }
  /** Approves every line of the case as a return. */
  const approve = () => service.approveReturnCase(caseId, { actorId: null, lines: caseLines.filter(Boolean).map((caseLineId) => ({ caseLineId, route: 'RETURN' as const })) }, new Date())
  if (options.caseKind !== 'none') await openCase('UNKNOWN')

  /** A money refund of `units` of order line `i` that waits for its payment (no goods). */
  const waitingRefund = async (i: number, units: number) => {
    await post()
    return rig.createSalesOrderRefund(db, {
      orderId: s.orderId, lines: [{ lineId: lines[i]!, productId: s.productId, description: 'sh', qty: units, totalBase: units * 10, totalForeign: units * 10 }],
      reason: 'Customer refund', creditNotePrefix: `GW${s.orderId.slice(-6)}-`, accountingSettings, activeAccountingConnector: 'xero', waitForPayment: true,
    })
  }
  /** The waiting refund's stock entry is posted, then its payment is recorded by hand. */
  const settleWaiting = async (result: Awaited<ReturnType<typeof waitingRefund>>, units: number) => {
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    await s.queueReversals(result.accountingSyncs)
    await db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    await s.release()
    await post()
    const { settleRefund } = await import('@/lib/domain/sales/refund-settlement')
    const settled = await settleRefund(result.createdRefund.id, 'BY_HAND', units * 10, new Date().toISOString().slice(0, 10))
    assert.equal(settled.ok, true, settled.ok ? '' : settled.error)
    await post()
  }

  /** Books `qty` line units (or units of one component) of order line `i` in. */
  const book = async (i: number, qty: number, how: { to?: 'A' | 'B' | 'returns' | 'SCRAP' | (string & {}); part?: number; requestId?: string; unitCost?: number } = {}) => {
    const parts = how.part === undefined ? s.parts.map((part, n) => ({ ...part, n, units: qty * part.factor })) : [{ ...s.parts[how.part]!, n: how.part, units: qty }]
    const to = how.to ?? 'returns'
    const results = []
    for (const part of parts) {
      results.push(await goodsIn.bookReturnGoodsIn({
        caseLineId: caseLines[i]!,
        productId: part.productId,
        qty: part.units,
        destination: to in warehouses ? warehouses[to as keyof typeof warehouses] : to,
        requestId: how.requestId ? `${how.requestId}:${part.n}` : randomUUID(),
        actor,
        ...(how.unitCost === undefined ? {} : { unitCost: { unitCostBase: how.unitCost, actor: stockActor } }),
      }))
    }
    return results
  }

  const post = () => db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
  const batch = async () => { await post(); await s.batch(); await post() }
  const promote = async () => { const { reconcileOrderAfterShipment } = await import('@/lib/domain/sales/shipment-service'); await reconcileOrderAfterShipment(db as never, { orderId: s.orderId }) }
  /** Ships `units` of each order line (all still open when not given). */
  const ship = async (units?: number[], prefer: 'A' | 'B' = 'A') => {
    const { createdShipments } = await rig.confirmSalesOrderShipments(db, s.orderId)
    const left = new Map(lines.map((id, i) => [id, units ? units[i] ?? 0 : Infinity]))
    const drafts = await db.shipment.findMany({ where: { id: { in: createdShipments.map((c: { id: string }) => c.id) } }, select: { id: true, warehouseId: true, lines: { select: { id: true, lineId: true, productId: true, qty: true } } } })
    drafts.sort((a, b) => Number(b.warehouseId === warehouses[prefer]) - Number(a.warehouseId === warehouses[prefer]))
    const go: string[] = []
    for (const draft of drafts) {
      let kept = 0
      for (const lineId of lines) {
        const mine = draft.lines.filter((line) => line.lineId === lineId)
        if (!mine.length) continue
        const factor = (productId: string) => s.parts.find((part) => part.productId === productId)!.factor
        const take = Math.min(...mine.map((line) => Number(line.qty) / factor(line.productId!)), left.get(lineId) ?? 0)
        left.set(lineId, (left.get(lineId) ?? 0) - take)
        for (const line of mine) {
          if (take > 0) { await db.shipmentLine.update({ where: { id: line.id }, data: { qty: D(take * factor(line.productId!)) } }); kept++ } else await db.shipmentLine.delete({ where: { id: line.id } })
        }
      }
      if (kept) go.push(draft.id); else await db.shipment.delete({ where: { id: draft.id } })
    }
    for (const id of go) { await s.dispatch(id); await promote() }
    return go.length
  }

  const productIds = [...new Set(s.parts.map((part) => part.productId))]
  const layerValue = async () => (await db.costLayer.findMany({ where: { productId: { in: productIds } }, select: { remainingQty: true, unitCostBase: true } }))
    .reduce((sum, layer) => sum + Number(layer.remainingQty) * Number(layer.unitCostBase), 0)
  const startValue = await layerValue()

  const receiptIds = async () => (await db.returnCaseReceipt.findMany({ where: { caseLine: { returnCase: { orderId: s.orderId } } }, select: { id: true } })).map((row) => row.id)
  /** The journals goods-in queued for this order. */
  const goodsJournals = async () => db.accountingSyncLog.findMany({
    where: { referenceType: { in: ['ReturnCaseReceipt', 'ReturnCaseReceiptReversal'] }, referenceId: { in: await receiptIds() }, status: { notIn: ['CANCELLED', 'FAILED'] } },
    orderBy: { createdAt: 'asc' },
  })
  const goodsNet = async (code: string) => (await goodsJournals())
    .flatMap((row) => (row.payload as { lines: JournalLine[] }).lines)
    .reduce((sum, line) => sum + (line.accountCode === code ? (line.debit ?? 0) - (line.credit ?? 0) : 0), 0)
  /** Ledger balances (DR - CR) over batch, refund, returns-inbox and goods-in journals. */
  const books = async () => {
    const inbox = await s.restockJournal()
    const net = async (code: string) => r2((await s.net(code)) + (await goodsNet(code)) + (inbox[code] ?? 0))
    const owedRows = await s.activity('refund_adoption_reclass_owed')
    const owed = r2(owedRows.reduce((sum, row) => sum + Number((row.metadata as { owedCostBase: number }).owedCostBase), 0))
    return {
      inventory: await net('1200'), allocated: await net('1210'), unearned: await net('2100'), cogs: await net('5000'),
      sales: await net('4000'), gain: await net('4900'), owed, layerChange: r2((await layerValue()) - startValue),
    }
  }
  /** Units on hand per warehouse, in line units of the first component. */
  const stock = async () => {
    const levels = await db.stockLevel.findMany({ where: { productId: s.parts[0]!.productId }, select: { warehouseId: true, quantity: true, reservedQty: true } })
    const of = (warehouseId: string) => Number(levels.find((level) => level.warehouseId === warehouseId)?.quantity ?? 0) / s.parts[0]!.factor
    return { A: of(warehouses.A), B: of(warehouses.B), returns: of(warehouses.returns), reserved: levels.reduce((sum, level) => sum + Number(level.reservedQty), 0) / s.parts[0]!.factor }
  }
  /**
   * What the dispatched units of every line cost, less `back[line]` units taken first sent first: the COGS that must be
   * left. Counted from the dispatch records only, not from anything goods-in wrote.
   */
  const cogsLeft = async (back: number[]) => {
    const shipments = await db.shipment.findMany({ where: { orderId: s.orderId, status: 'SHIPPED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { lines: true } })
    let value = 0
    for (const [i, lineId] of lines.entries()) {
      for (const part of s.parts) {
        let skip = back[i]! * part.factor
        for (const entry of shipments.flatMap((row) => row.lines).filter((row) => row.lineId === lineId && row.productId === part.productId)
          .flatMap((row) => (row.costLayerSnapshot ?? []) as Array<{ qty: string; unitCostBase: string }>)) {
          const gone = Math.min(Number(entry.qty), skip)
          skip -= gone
          value += (Number(entry.qty) - gone) * Number(entry.unitCostBase)
        }
      }
    }
    return r2(value)
  }
  /** Sends whatever is still owed and runs the batch until nothing is left to journal. */
  const finish = async () => {
    await batch()
    for (let i = 0; i < 3; i++) {
      if ((await db.orderAllocation.count({ where: { orderId: s.orderId } })) === 0) break
      let shipped = 0
      try { shipped = await ship() } catch (error) { if (!/already covered by active/.test((error as Error).message)) throw error; break }
      if (!shipped) break
      await batch()
    }
    await batch()
    return books()
  }

  const clean = async () => {
    const ids = await receiptIds()
    const cases = (await db.returnCase.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((row) => row.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceType: { in: ['ReturnCaseReceipt', 'ReturnCaseReceiptReversal'] }, referenceId: { in: ids } } })
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: ids } } })
    await db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: ids } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.salesOrderRefundLine.updateMany({ where: { refund: { orderId: s.orderId } }, data: { returnCaseLineId: null } })
    await db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { returnCaseId: null } })
    await db.returnCase.deleteMany({ where: { id: { in: cases } } })
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await s.clean()
    await db.stockLevel.deleteMany({ where: { warehouseId: second.id } })
    await db.warehouse.delete({ where: { id: second.id } })
    await db.setting.deleteMany({ where: { key: RETURN_CASES_SWITCH_KEY } })
  }

  return {
    s, db, rig, goodsIn, service, lines, caseLines, warehouses, openCase, approve, book, ship, batch, post, books, stock, finish, cogsLeft,
    goodsJournals, receiptIds, layerValue, clean, waitingRefund, settleWaiting,
    get caseId() { return caseId },
    caseRow: () => db.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: { lines: true, events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] } } }),
  }
}
export type World = Awaited<ReturnType<typeof openGoodsInWorld>>

export async function withWorld<T>(options: WorldOptions, body: (world: World) => Promise<T>): Promise<T> {
  const world = await openGoodsInWorld(options)
  try {
    return await body(world)
  } finally {
    await world.clean()
  }
}

/** What must hold at the end, from the stock side. `onHand` is every unit that is in a warehouse, in line units. */
export function assertBooks(books: Awaited<ReturnType<World['books']>>, options: { label?: string; unrefundedRestock?: boolean } = {}) {
  const label = options.label ?? ''
  assert.equal(books.allocated, 0, `${label} 1210 ${JSON.stringify(books)}`)
  assert.equal(books.unearned, 0, `${label} 2100 ${JSON.stringify(books)}`)
  assert.ok(Math.abs(books.inventory - books.layerChange) <= 0.02, `${label} 1200 against the cost layers ${JSON.stringify(books)}`)
  assert.ok(Math.abs(books.cogs + books.gain + books.layerChange) <= 0.02, `${label} COGS against the cost layers ${JSON.stringify(books)}`)
  if (!options.unrefundedRestock) assert.ok(Math.abs(books.owed + books.gain) <= 0.02, `${label} restock gain against the owed reclass ${JSON.stringify(books)}`)
}

export { BATCH_TYPES, assert }
