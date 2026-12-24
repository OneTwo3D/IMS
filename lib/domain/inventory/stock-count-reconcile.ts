/**
 * Writing and stamping stock count lines, inside the caller's transaction. Shared by the Stock Counts page actions
 * (app/actions/stock-counts.ts) and the handheld scanner's line save (lib/mobile/stock-counts.ts).
 * Lock order everywhere: the count row, then the warehouse's stock-level rows.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { detectStockCountDrift, isMatchedStockCountLine, type StockCountDrift } from '@/lib/domain/inventory/stock-count'

/**
 * Make sure a stock row exists for every product about to be read and posted against, so the FOR UPDATE that follows locks it.
 * A prepared count may hold a product with no stock row; without a row to lock, a receipt could create it between the live
 * read and the adjustment, and the adjustment would then add to the receipt instead of replacing the book figure.
 * INSERT ... ON CONFLICT DO NOTHING (skipDuplicates): an existing row is left as it is.
 */
export async function materialiseStockRowsTx(tx: Prisma.TransactionClient, warehouseId: string, productIds: string[]): Promise<void> {
  await tx.stockLevel.createMany({
    // Sorted, so that two writers insert missing stock rows in the same order.
    data: [...productIds].sort().map((productId) => ({ productId, warehouseId, quantity: 0 })),
    skipDuplicates: true,
  })
}

/** `loadedQty`, when sent, is the figure the page showed for the line: see assertLoadedFiguresCurrent. */
export type CountLineInput = { lineId: string; countedQty: number | null; loadedQty?: number | null }

/** The count is not the one the caller was looking at. Nothing was written. */
export class StockCountChangedError extends Error {}

const at4 = (value: Prisma.Decimal | number) => new Prisma.Decimal(value).toDecimalPlaces(4)
const sameAt4 = (a: Prisma.Decimal | number | null, b: Prisma.Decimal | number | null) =>
  a == null || b == null ? a == null && b == null : at4(a).eq(at4(b))

/**
 * Refuses a write over a figure the caller never saw (the handheld scanner or another tab saved it since the page loaded).
 * Call under the count row lock, before persisting. A line without `loadedQty` is not checked, and writing the figure the
 * line already holds changes nothing, so neither is a conflict.
 */
export function assertLoadedFiguresCurrent(
  counts: CountLineInput[],
  lines: Array<{ id: string; sku: string; countedQty: Prisma.Decimal | null }>,
  nothing: 'saved' | 'reconciled' | 'posted',
): void {
  const byId = new Map(lines.map((l) => [l.id, l]))
  const stale: string[] = []
  for (const c of counts) {
    if (c.loadedQty === undefined) continue
    const line = byId.get(c.lineId)
    if (!line) {
      stale.push('a line that is no longer on the count')
      continue
    }
    if (sameAt4(line.countedQty, c.loadedQty) || sameAt4(line.countedQty, c.countedQty)) continue
    stale.push(`${line.sku} (now ${line.countedQty == null ? 'no figure' : Number(line.countedQty)}, this page had ${c.loadedQty == null ? 'no figure' : c.loadedQty})`)
  }
  if (stale.length === 0) return
  throw new StockCountChangedError(
    `Nothing was ${nothing}: ${stale.length} line(s) were counted elsewhere since this page loaded: ${stale.join('; ')}. `
    + 'The page now shows the saved figures. Type a figure again where yours should replace it.',
  )
}

export type ShownCountLine = { lineId: string; countedQty: number | null; reconciledQty: number | null }

/**
 * Authorising books every counted line, also ones the page did not change, so the whole count has to be the one the page showed:
 * the same counted figure and the same reconcile stamp on every line, no counted line the page did not have, and none it had gone.
 */
export function assertCountAsShown(
  shown: ShownCountLine[],
  lines: Array<{ id: string; sku: string; countedQty: Prisma.Decimal | null; reconciledQty: Prisma.Decimal | null }>,
): void {
  const byId = new Map(shown.map((l) => [l.lineId, l]))
  const changed = lines.filter((l) => {
    const seen = byId.get(l.id) ?? { countedQty: null, reconciledQty: null }
    const sameStamp = l.reconciledQty == null || seen.reconciledQty == null
      ? l.reconciledQty == null && seen.reconciledQty == null
      : new Prisma.Decimal(l.reconciledQty).eq(new Prisma.Decimal(seen.reconciledQty))
    return !sameStamp || !sameAt4(l.countedQty, seen.countedQty)
  })
  const onCount = new Set(lines.map((l) => l.id))
  const removed = shown.filter((l) => l.countedQty != null && !onCount.has(l.lineId)).length
  if (changed.length === 0 && removed === 0) return
  const what = [...changed.map((l) => l.sku), ...(removed > 0 ? [`${removed} counted line(s) removed from the count`] : [])]
  throw new StockCountChangedError(
    `Nothing was posted: this count changed since this page loaded (counted, reconciled or removed elsewhere): ${what.join(', ')}. `
    + 'Check the figures now shown, then authorise again.',
  )
}

/**
 * Persist counted quantities + reported variance for a count's lines, in-tx.
 *
 * A line whose counted quantity CHANGES loses its reconcile stamp: the variance the operator reviewed was
 * for the earlier figure, so the line has to be reconciled again before the count can be authorised. A line
 * re-submitted with the figure it already holds keeps its stamp (saving the form is not a new count).
 */
export async function persistCountsTx(
  tx: Prisma.TransactionClient,
  counts: CountLineInput[],
  expectedById: Map<string, number>,
  previousCountedById: Map<string, number | null>,
): Promise<void> {
  for (const c of counts) {
    if (!expectedById.has(c.lineId)) continue
    const variance = c.countedQty == null
      ? null
      : new Prisma.Decimal(c.countedQty).sub(expectedById.get(c.lineId)!).toDecimalPlaces(4).toNumber()
    const previous = previousCountedById.get(c.lineId) ?? null
    const unchanged = previous === null
      ? c.countedQty === null
      : c.countedQty !== null && new Prisma.Decimal(previous).toDecimalPlaces(4).eq(new Prisma.Decimal(c.countedQty).toDecimalPlaces(4))
    await tx.stockCountLine.update({
      where: { id: c.lineId },
      data: { countedQty: c.countedQty, variance, ...(unchanged ? {} : { reconciledQty: null }) },
    })
  }
}

/** A count's lines as they are stored now, with the quantities as exact decimals. */
export function readCountLinesTx(tx: Prisma.TransactionClient, countId: string) {
  return tx.stockCountLine.findMany({
    where: { countId },
    select: { id: true, productId: true, sku: true, expectedQty: true, countedQty: true, reconciledQty: true },
  })
}

/** A counted line as the in-lock reconcile sees it: its saved counted figure and the live on-hand just read under the stock lock. */
export type ReconcileCandidate = { lineId: string; countedQty: number; liveOnHand: number }

/**
 * THE ONE ACCEPT PATH. Stamps, under the count lock and the stock-level locks, the on-hand each COUNTED line is
 * being reconciled against, and refreshes the line's book figure and variance to it. The operator's own
 * Reconcile, the bulk accept and the scanner's line save run this, so every one writes a line the same way.
 *
 * A MATCHED line (counted figure equals the on-hand it was stamped with) is finished and is not stamped again:
 * re-stamping it after a sale would turn a correct count into a difference that books the sale back. It is
 * reported as accepted when its counted figure is the one asked about. `restampMatched` (the scanner's line save,
 * which is a new count) stamps it like any other.
 *
 * `eligible`, when given, is evaluated per line AFTER the live on-hand was read under lock; a line it refuses is
 * left untouched and reported back as excluded. The bulk accept uses it to re-validate every line at commit time.
 * Writes no stock movement and no ledger entry.
 */
export async function reconcileCountTx(
  tx: Prisma.TransactionClient,
  input: {
    countId: string
    counts?: CountLineInput[]
    lineIds?: string[]
    eligible?: (c: ReconcileCandidate) => boolean
    restampMatched?: boolean
  },
): Promise<{ refreshed: StockCountDrift[]; accepted: string[]; excluded: string[] }> {
  const { countId, counts, lineIds, eligible, restampMatched } = input
  await tx.$queryRaw`SELECT id FROM stock_counts WHERE id = ${countId} FOR UPDATE`
  const count = await tx.stockCount.findUnique({
    where: { id: countId },
    select: { status: true, warehouseId: true, lines: { select: { id: true, sku: true, expectedQty: true, countedQty: true } } },
  })
  if (!count) throw new Error('Stock count not found.')
  if (count.status === 'COMPLETED' || count.status === 'CANCELLED') throw new Error('This stock count can no longer be reconciled.')
  if (counts && counts.length > 0) {
    assertLoadedFiguresCurrent(counts, count.lines, 'reconciled')
    await persistCountsTx(
      tx,
      counts,
      new Map(count.lines.map((l) => [l.id, Number(l.expectedQty)])),
      new Map(count.lines.map((l) => [l.id, l.countedQty == null ? null : Number(l.countedQty)])),
    )
  }
  const wanted = lineIds ? new Set(lineIds) : null

  // Read after the persist: a figure that changed has lost its stamp.
  const counted = (await readCountLinesTx(tx, countId))
    .filter((l) => l.countedQty != null && (wanted === null || wanted.has(l.id)))
  if (counted.length === 0 && !eligible) throw new Error('Count at least one line before reconciling.')

  const finished = restampMatched ? [] : counted.filter(isMatchedStockCountLine)
  const finishedIds = new Set(finished.map((l) => l.id))
  const open = counted
    .filter((l) => !finishedIds.has(l.id))
    .map((l) => ({
      lineId: l.id,
      productId: l.productId,
      sku: l.sku,
      countedQty: Number(l.countedQty),
      reconciledQty: l.reconciledQty == null ? null : Number(l.reconciledQty),
    }))

  const productIds = open.map((l) => l.productId)
  if (productIds.length > 0) {
    await materialiseStockRowsTx(tx, count.warehouseId, productIds)
    await tx.$queryRaw`SELECT id FROM stock_levels WHERE "warehouseId" = ${count.warehouseId} AND "productId" = ANY(${productIds}::text[]) ORDER BY "productId", "warehouseId" FOR UPDATE`
  }
  const levels = productIds.length > 0
    ? await tx.stockLevel.findMany({ where: { warehouseId: count.warehouseId, productId: { in: productIds } }, select: { productId: true, quantity: true } })
    : []
  const liveBook = new Map(levels.map((l) => [l.productId, new Prisma.Decimal(l.quantity)]))

  const accepted: string[] = []
  const excluded: string[] = []
  for (const l of finished) {
    const liveAtStamp = Number(l.reconciledQty)
    ;(!eligible || eligible({ lineId: l.id, countedQty: Number(l.countedQty), liveOnHand: liveAtStamp }) ? accepted : excluded).push(l.id)
  }
  const toWrite = open.filter((l) => {
    if (!eligible) return true
    const ok = eligible({ lineId: l.lineId, countedQty: l.countedQty, liveOnHand: (liveBook.get(l.productId) ?? new Prisma.Decimal(0)).toNumber() })
    ;(ok ? accepted : excluded).push(l.lineId)
    return ok
  })
  if (!eligible) accepted.push(...toWrite.map((l) => l.lineId))

  // What moved since the previous stamp (for the operator); a never-stamped line is not "moved".
  const refreshed = detectStockCountDrift(toWrite, new Map([...liveBook].map(([k, v]) => [k, v.toNumber()]))).filter((d) => d.earlierOnHand != null)

  for (const l of toWrite) {
    const live = liveBook.get(l.productId) ?? new Prisma.Decimal(0)
    await tx.stockCountLine.update({
      where: { id: l.lineId },
      data: {
        reconciledQty: live,
        expectedQty: live.toDecimalPlaces(4),
        variance: new Prisma.Decimal(l.countedQty).sub(live).toDecimalPlaces(4),
      },
    })
  }
  if (toWrite.length > 0) {
    await tx.stockCount.update({
      where: { id: countId },
      data: { reconciledAt: new Date(), ...(count.status === 'DRAFT' ? { status: 'IN_PROGRESS' as const, startedAt: new Date() } : {}) },
    })
  }
  return { refreshed, accepted, excluded }
}
