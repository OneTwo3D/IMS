/**
 * What the case page shows about goods: per line what is awaited and what can still be booked, the bookings, and the
 * journals that did not get through. Writes nothing and carries no money.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { RETURN_CASE_GOODS_IN_REFERENCE, RETURN_CASE_UNDO_REFERENCE } from '@/lib/domain/returns/goods-in-posting'
import { pickReturnUnits, readOrderUnits } from '@/lib/domain/returns/goods-in-units'

const SCRAP = 'SCRAP'

export type GoodsInLineProduct = {
  productId: string
  sku: string
  name: string
  /** Units approved to come back, neither booked nor given up. Null while nothing is approved. */
  expected: number | null
  /** How many more may be booked: what was sent and has not come back. */
  bookable: number
  /** The dispatch cost of some of those units is not on record. */
  costUnknown: boolean
  booked: Array<{ to: string; qty: number }>
}

export type GoodsInLine = {
  caseLineId: string
  label: string
  /** The line can take goods: a return line, or any line of an undecided case of unknown kind. */
  takesGoods: boolean
  /** Line units that may still be marked as never arriving. */
  awaited: number
  notArrived: number
  notArrivedReason: string | null
  products: GoodsInLineProduct[]
}

export type GoodsInBooking = {
  receiptId: string
  sku: string
  qty: number
  to: string
  at: Date
  by: string | null
  takenBack: { at: Date; by: string | null } | null
}

export type GoodsInProblem = { receiptId: string; text: string }

export async function readCaseGoodsIn(client: Prisma.TransactionClient, caseId: string) {
  const row = await client.returnCase.findUnique({
    where: { id: caseId },
    select: {
      orderId: true, kind: true, decidedAt: true, rejectedAt: true, withdrawnAt: true, openQuestion: true, proofOfSendingAt: true,
      lines: {
        orderBy: [{ salesOrderLineId: 'asc' }, { id: 'asc' }],
        select: {
          id: true, salesOrderLineId: true, componentProductId: true, route: true, approvedQty: true,
          receivedQty: true, scrappedQty: true, notArrivedQty: true, notArrivedReason: true,
          salesOrderLine: { select: { sku: true, description: true } },
          receipts: { orderBy: [{ bookedAt: 'asc' }, { id: 'asc' }] },
        },
      },
    },
  })
  if (!row) return null

  const units = await readOrderUnits(client, row.orderId)
  const receipts = row.lines.flatMap((line) => line.receipts)
  const productIds = new Set<string>(receipts.map((receipt) => receipt.productId))
  for (const line of row.lines) {
    if (line.componentProductId) productIds.add(line.componentProductId)
    else for (const requirement of units.lines.get(line.salesOrderLineId)?.requirements ?? []) productIds.add(requirement.productId)
  }
  const products = new Map((productIds.size === 0 ? [] : await client.product.findMany({ where: { id: { in: [...productIds] } }, select: { id: true, sku: true, name: true } })).map((product) => [product.id, product]))
  const warehouses = await client.warehouse.findMany({ orderBy: [{ code: 'asc' }], select: { id: true, code: true, name: true, type: true, active: true } })
  const codeOf = new Map(warehouses.map((warehouse) => [warehouse.id, warehouse.code]))
  const toName = (destination: string) => (destination === SCRAP ? 'scrap' : codeOf.get(destination) ?? 'a warehouse')
  const userIds = [...new Set(receipts.flatMap((receipt) => [receipt.bookedById, receipt.reversedById]).filter((id): id is string => Boolean(id)))]
  const users = new Map((userIds.length === 0 ? [] : await client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })).map((user) => [user.id, user.name]))

  const decided = row.decidedAt !== null
  const open = !row.rejectedAt
  const lines: GoodsInLine[] = row.lines.map((line) => {
    const orderLine = units.lines.get(line.salesOrderLineId)
    const takesGoods = open && !orderLine?.unreadable && line.route !== 'CANCEL' && (decided || row.kind === 'UNKNOWN')
    const parts = line.componentProductId
      ? [{ productId: line.componentProductId, factor: toDecimal(1) }]
      : orderLine?.requirements ?? []
    const live = line.receipts.filter((receipt) => !receipt.reversedAt)
    const awaited = decided && !row.rejectedAt && !row.withdrawnAt && line.route === 'RETURN'
      ? Math.max(0, Number(line.approvedQty ?? 0) - Number(line.receivedQty) - Number(line.scrappedQty) - Number(line.notArrivedQty))
      : 0
    return {
      caseLineId: line.id,
      label: line.componentProductId ? `${line.salesOrderLine.description} (part of a kit)` : `${line.salesOrderLine.sku ? `${line.salesOrderLine.sku} - ` : ''}${line.salesOrderLine.description}`,
      takesGoods,
      awaited,
      notArrived: Number(line.notArrivedQty),
      notArrivedReason: line.notArrivedReason,
      products: parts.map(({ productId, factor }) => {
        const mine = live.filter((receipt) => receipt.productId === productId)
        const bookedQty = mine.reduce((sum, receipt) => sum + Number(receipt.qty), 0)
        const booked = new Map<string, number>()
        for (const receipt of mine) booked.set(toName(receipt.destination), (booked.get(toName(receipt.destination)) ?? 0) + Number(receipt.qty))
        // More than can ever be picked, so the answer is what is available.
        const all = takesGoods ? pickReturnUnits(units, line.salesOrderLineId, productId, toDecimal(1_000_000_000)) : { available: toDecimal(0) }
        const bookable = 'available' in all ? all.available.toNumber() : 0
        const choice = bookable > 0 ? pickReturnUnits(units, line.salesOrderLineId, productId, toDecimal(bookable)) : null
        const expected = line.approvedQty === null || line.route !== 'RETURN'
          ? null
          : Math.max(0, (Number(line.approvedQty) - Number(line.notArrivedQty)) * factor.toNumber() - bookedQty)
        return {
          productId,
          sku: products.get(productId)?.sku ?? '',
          name: products.get(productId)?.name ?? '',
          expected,
          bookable,
          costUnknown: choice !== null && 'picked' in choice && choice.picked.some((entry) => entry.unitCostBase === null),
          booked: [...booked].map(([to, qty]) => ({ to, qty })),
        }
      }),
    }
  })

  const bookings: GoodsInBooking[] = receipts
    .sort((a, b) => a.bookedAt.getTime() - b.bookedAt.getTime() || a.id.localeCompare(b.id))
    .map((receipt) => ({
      receiptId: receipt.id,
      sku: products.get(receipt.productId)?.sku ?? '',
      qty: Number(receipt.qty),
      to: toName(receipt.destination),
      at: receipt.bookedAt,
      by: receipt.bookedById ? users.get(receipt.bookedById) ?? null : null,
      takenBack: receipt.reversedAt ? { at: receipt.reversedAt, by: receipt.reversedById ? users.get(receipt.reversedById) ?? null : null } : null,
    }))

  return {
    lines,
    bookings,
    destinations: warehouses.filter((warehouse) => warehouse.active).map((warehouse) => ({ id: warehouse.id, label: `${warehouse.code} - ${warehouse.name}${warehouse.type === 'QUARANTINE' ? ' (quarantine)' : ''}` })),
    problems: await readPostingProblems(client, bookings),
    openQuestion: row.openQuestion,
    proofOfSendingAt: row.proofOfSendingAt,
  }
}

export type CaseGoodsIn = NonNullable<Awaited<ReturnType<typeof readCaseGoodsIn>>>

/** Journals of this case's bookings that are owed or that the accounting system refused. */
async function readPostingProblems(client: Prisma.TransactionClient, bookings: readonly GoodsInBooking[]): Promise<GoodsInProblem[]> {
  if (bookings.length === 0) return []
  const where = { referenceType: { in: [RETURN_CASE_GOODS_IN_REFERENCE, RETURN_CASE_UNDO_REFERENCE] }, referenceId: { in: bookings.map((booking) => booking.receiptId) } }
  const [owed, failed] = await Promise.all([
    client.accountingPostingRefusal.findMany({ where: { ...where, resolvedAt: null }, select: { referenceType: true, referenceId: true, remedy: true } }),
    client.accountingSyncLog.findMany({ where: { ...where, status: 'FAILED' }, select: { referenceType: true, referenceId: true } }),
  ])
  const named = (referenceType: string, receiptId: string) => {
    const booking = bookings.find((entry) => entry.receiptId === receiptId)!
    return `The accounting journal for ${referenceType === RETURN_CASE_UNDO_REFERENCE ? 'taking back ' : ''}${booking.qty} x ${booking.sku} (${booking.to})`
  }
  return [
    ...owed.map((entry) => ({
      receiptId: entry.referenceId,
      text: `${named(entry.referenceType, entry.referenceId)} is owed: IMS did not send it. ${entry.remedy} Accounts finds it under Integrations, Exceptions, and marks it handled there.`,
    })),
    ...failed.map((entry) => ({
      receiptId: entry.referenceId,
      text: `${named(entry.referenceType, entry.referenceId)} was refused by the accounting system. Accounts can read the error and retry it under Integrations.`,
    })),
  ]
}
