/**
 * PHYSICAL RETURN PROOF: the ONE rule for "did these refunded units really come back?".
 *
 * A WooCommerce / IMS refund quantity (or a restock flag on it) is NEVER proof: it is the customer's money
 * coming back, and says nothing about goods (chargebacks and goodwill refunds leave the goods with the customer).
 * Owner rule (2026-12-12): a refunded unit counts as physically returned ONLY when
 *
 *   (a) it is booked into a QUARANTINE warehouse (type QUARANTINE), OR
 *   (b) it is booked into the RESTOCK warehouse (the warehouse the owner calls "restock"), OR
 *   (c) a Fulfillable (warehouse system) return is logged for it (a returns-inbox row, from any warehouse-system connector, for that order and product).
 *
 * Anything else (a booking into any other warehouse, a bare refund quantity) is NOT proven, and unproven units
 * stay in transit / unavailable: they must not be handed to backorders.
 *
 * HOW THE RESTOCK WAREHOUSE IS RECOGNISED (owner ruling 2026-12-12). By its TYPE only: a warehouse whose type is RESTOCK (the existing
 * WarehouseType value, set in Settings > Warehouses). Not by code, not by name: a warehouse merely named "Restock" but typed
 * Standard proves nothing. The first load declares the Qoblex "Restock" warehouse (code RESTOCK) with type RESTOCK in the apply manifest's
 * expectWarehouses, which the apply run verifies. No setting is involved.
 *
 * Pure parts first (no database), then the readers that gather the facts for them.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { isQuarantineWarehouseType } from '@/lib/domain/inventory/quarantine-warehouse'

export const RESTOCK_WAREHOUSE_TYPE = 'RESTOCK' as const

export type ProofWarehouse = {
  code?: string | null
  name?: string | null
  type?: string | null
}

export type PhysicalReturnProofBasis = 'quarantine_booking' | 'restock_warehouse_booking' | 'wms_return_logged'

export type PhysicalReturnProof =
  | { proven: true; basis: PhysicalReturnProofBasis }
  | { proven: false; basis: null }

/** Is this warehouse the restock warehouse (rule b)? Type RESTOCK only; code and name play no part. */
export function isRestockWarehouse(warehouse: ProofWarehouse): boolean {
  return warehouse.type === RESTOCK_WAREHOUSE_TYPE
}

/** Rules (a) and (b): does a booking into this warehouse prove a physical return? */
export function warehouseBookingProofBasis(warehouse: ProofWarehouse): PhysicalReturnProofBasis | null {
  if (isQuarantineWarehouseType(warehouse.type)) return 'quarantine_booking'
  if (isRestockWarehouse(warehouse)) return 'restock_warehouse_booking'
  return null
}

/**
 * THE predicate. Pure. `bookedInto` is the warehouse the units were booked into (null when they were not booked
 * anywhere, e.g. a bare refund quantity); `wmsReturnLogged` is whether a Fulfillable return is logged for them.
 */
export function physicalReturnProof(input: {
  bookedInto: ProofWarehouse | null
  wmsReturnLogged: boolean
}): PhysicalReturnProof {
  if (input.bookedInto) {
    const basis = warehouseBookingProofBasis(input.bookedInto)
    if (basis) return { proven: true, basis }
  }
  if (input.wmsReturnLogged) return { proven: true, basis: 'wms_return_logged' }
  return { proven: false, basis: null }
}

type ProofReader = Pick<Prisma.TransactionClient, 'warehouse' | 'wmsReturnsInbox' | 'salesOrderRefund' | 'stockMovement' | 'returnExpectationLine'>

/** Rule (c), the row filter: a returns-inbox row is a logged return when it is not erased and not dismissed. Every reader uses this. */
export const LOGGED_WMS_RETURN_ROW_FILTER = { erasedAt: null, status: { not: 'DISMISSED' } } as const

/** Rule (c) for a row already in memory (same test as LOGGED_WMS_RETURN_ROW_FILTER). */
export function isLoggedWmsReturnRow(row: { status: string; erasedAt?: Date | null }): boolean {
  return row.status !== 'DISMISSED' && !row.erasedAt
}

/**
 * Rule (c): which of these products have a Fulfillable (warehouse system) return logged for the order? A row counts when it
 * names the product, is not erased and was not dismissed (a dismissed row is the warehouse saying it was not a
 * return of these goods). A returns-inbox row is the log: its restock status does not matter, the parcel reached
 * the warehouse.
 */
export async function productsWithLoggedWmsReturn(
  client: Pick<Prisma.TransactionClient, 'wmsReturnsInbox'>,
  params: { orderId: string; productIds: readonly string[] },
): Promise<Set<string>> {
  const ids = [...new Set(params.productIds.filter(Boolean))]
  if (ids.length === 0) return new Set()
  const rows = await client.wmsReturnsInbox.findMany({
    where: {
      orderId: params.orderId,
      productId: { in: ids },
      ...LOGGED_WMS_RETURN_ROW_FILTER,
    },
    select: { productId: true },
  })
  return new Set(rows.flatMap((row) => (row.productId ? [row.productId] : [])))
}

/**
 * Rule (c), QUANTITY-AWARE: how many units of each product does the Fulfillable return log still prove for the order, after the refunds that
 * already drew on it? A logged return of 1 unit proves ONE refunded unit, not every later refunded unit of the product on the order.
 *
 * pool     = the quantity of the logged (non-erased, non-dismissed) returns-inbox rows for the order and product (a row with no quantity counts 1).
 * released = the units the order's OTHER earlier refunds actually BOOKED BACK (their RETURN_INBOUND movements, which are in COMPONENT units, so a
 *            kit refund counts its components and an unshipped or never-returned unit counts nothing; an earlier IN-TRANSIT refund, which books
 *            no movement, counts the units its return document claims, in component units, less those written off, whatever warehouse it was aimed at)
 *            into a warehouse that does not prove by itself (a refund NOT in transit booked into quarantine or a RESTOCK-type warehouse proves on its
 *            own booking and leaves the log alone). Rows adopted by a refund are not in the pool, and rows logged once a LATER return document existed
 *            are that document's (the fence allocateProofToLines applies). A refund draws on
 *            the log whether or not it was offered to backorders, so the count is conservative: erring towards "not proven" only holds
 *            backorders back, never releases goods that are not here.
 * Returns max(0, pool - released) per product.
 */
export async function loggedWmsReturnUnitsAvailable(
  client: ProofReader,
  params: { orderId: string; productIds: readonly string[]; excludeRefundId?: string },
): Promise<Map<string, Decimal>> {
  const ids = [...new Set(params.productIds.filter(Boolean))]
  const out = new Map<string, Decimal>()
  if (ids.length === 0) return out
  const rows = await client.wmsReturnsInbox.findMany({
    // A row a refund ADOPTED is that refund's parcel (it books no movement and has no document line for it), so it is never available to another refund.
    where: { orderId: params.orderId, productId: { in: ids }, refundAdoptions: { none: {} }, ...LOGGED_WMS_RETURN_ROW_FILTER },
    select: { productId: true, qty: true, status: true, receivedAt: true, createdAt: true },
  })
  const zero = toDecimal(0)
  const self = params.excludeRefundId
    ? await client.salesOrderRefund.findUnique({ where: { id: params.excludeRefundId }, select: { createdAt: true } })
    : null
  // THE FENCE (the same one allocateProofToLines applies to a restock-at-once booking): a parcel logged once a LATER return document of the order and
  // product existed is that document's, so the judged refund cannot use it. Per product: the earliest later document's creation time.
  const fenceAt = new Map<string, number>()
  if (self) {
    const laterLines = await client.returnExpectationLine.findMany({
      where: {
        productId: { in: ids },
        expectation: { orderId: params.orderId, createdAt: { gt: self.createdAt }, ...(params.excludeRefundId ? { refundId: { not: params.excludeRefundId } } : {}) },
      },
      select: { productId: true, expectation: { select: { createdAt: true } } },
    })
    for (const line of laterLines) {
      const created = line.expectation.createdAt.getTime()
      const known = fenceAt.get(line.productId)
      if (known === undefined || created < known) fenceAt.set(line.productId, created)
    }
  }
  const pool = new Map<string, Decimal>()
  const restockedPool = new Map<string, Decimal>()
  for (const row of rows) {
    if (!row.productId) continue
    const fence = fenceAt.get(row.productId)
    if (fence !== undefined && (row.receivedAt ?? row.createdAt).getTime() >= fence) continue
    const units = row.qty == null ? toDecimal(1) : toDecimal(row.qty as DecimalInput)
    pool.set(row.productId, (pool.get(row.productId) ?? zero).add(units))
    if (row.status === 'RESTOCKED') restockedPool.set(row.productId, (restockedPool.get(row.productId) ?? zero).add(units))
  }
  const released = new Map<string, Decimal>()
  const release = (productId: string, units: Decimal) => released.set(productId, (released.get(productId) ?? zero).add(units))
  if (pool.size > 0) {
    const refunds = await client.salesOrderRefund.findMany({
      where: {
        orderId: params.orderId,
        deletedAt: null,
        returnWarehouseId: { not: null },
        chargeback: false,
        ...(params.excludeRefundId ? { id: { not: params.excludeRefundId } } : {}),
        ...(self ? { createdAt: { lt: self.createdAt } } : {}),
      },
      select: { id: true, returnWarehouseId: true, returnInTransit: true },
    })
    const warehouseIds = [...new Set(refunds.flatMap((refund) => (refund.returnWarehouseId ? [refund.returnWarehouseId] : [])))]
    const warehouses = warehouseIds.length === 0 ? [] : await client.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, code: true, name: true, type: true } })
    const provesItself = new Set(warehouses.filter((warehouse) => warehouseBookingProofBasis(warehouse) != null).map((warehouse) => warehouse.id))
    // An IN-TRANSIT refund books nothing at refund time: its parcel is booked later, into whichever warehouse the operator picks on the restock (the
    // intended warehouse is informational), so even an in-transit refund aimed at a quarantine or RESTOCK warehouse can have its parcel restocked into an
    // ordinary one. Only a refund that is NOT in transit proves itself by its own booking into such a warehouse and leaves the log alone.
    const releasing = refunds.filter((refund) => refund.returnWarehouseId && (refund.returnInTransit || !provesItself.has(refund.returnWarehouseId)))
    const releasingRefundIds = releasing.filter((refund) => !refund.returnInTransit).map((refund) => refund.id)
    // An earlier IN-TRANSIT refund books no movement of its own, yet its parcel is the one the log holds for it, and it stays drawn after the
    // returns-in-transit switch is turned off. Its return document claims the log (oldest document first), in COMPONENT units:
    //  - the units still OPEN (qty - received - written off): the parcel has not been received, so any logged parcel may be it. Written-off units never came back.
    //  - the units RECEIVED: the arrival booked them from RESTOCKED rows, so they claim only what the RESTOCKED rows still in the pool hold. A received
    //    document whose row was later erased or dismissed has nothing left to claim (it is closed, so it cannot be written off, and must not hold a later
    //    refund's own parcel for ever). This never over-proves: the claim is capped by rows that are really there.
    // Deliberately NOT "the units proven so far": a later restock-at-once refund's booking uses up the earliest rows in the proof allocation, so the
    // document would read as unproven exactly when it needs to hold the parcel.
    const inTransitRefundIds = releasing.filter((refund) => refund.returnInTransit).map((refund) => refund.id)
    if (inTransitRefundIds.length > 0) {
      const documentLines = await client.returnExpectationLine.findMany({
        where: { expectation: { refundId: { in: inTransitRefundIds } }, productId: { in: ids } },
        select: { productId: true, qty: true, qtyReceived: true, qtyWrittenOff: true },
      })
      const receivedClaim = new Map<string, Decimal>()
      for (const line of documentLines) {
        const qty = toDecimal(line.qty as DecimalInput)
        const receivedUnits = toDecimal(line.qtyReceived as DecimalInput)
        const writtenOff = toDecimal(line.qtyWrittenOff as DecimalInput)
        const open = qty.sub(receivedUnits).sub(writtenOff)
        if (open.gt(0)) release(line.productId, open)
        if (receivedUnits.gt(0)) receivedClaim.set(line.productId, (receivedClaim.get(line.productId) ?? zero).add(receivedUnits))
      }
      for (const [productId, receivedUnits] of receivedClaim) {
        const held = restockedPool.get(productId) ?? zero
        release(productId, receivedUnits.lt(held) ? receivedUnits : held)
      }
    }
    if (releasingRefundIds.length > 0) {
      const movements = await client.stockMovement.findMany({
        where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: releasingRefundIds }, productId: { in: ids } },
        select: { productId: true, qty: true, toWarehouseId: true, referenceId: true },
      })
      const warehouseByRefund = new Map(refunds.map((refund) => [refund.id, refund.returnWarehouseId]))
      for (const movement of movements) {
        // Only the booking into the warehouse the refund claimed (a later move of the units elsewhere is not a second return).
        if (movement.toWarehouseId !== warehouseByRefund.get(movement.referenceId ?? '')) continue
        release(movement.productId, toDecimal(movement.qty as DecimalInput))
      }
    }
  }
  for (const [productId, total] of pool) {
    const left = total.sub(released.get(productId) ?? zero)
    out.set(productId, left.gt(0) ? left : zero)
  }
  return out
}

export type ReturnedProductsByProof = {
  /** Products whose return is proven, with why. */
  proven: Map<string, PhysicalReturnProofBasis>
  /** Products that are NOT proven: they stay in transit / unavailable and are not handed to backorders. */
  unproven: string[]
}

/**
 * Split the products of a refund's return booking into proven and unproven. `warehouseId` is the warehouse the
 * refund booked them into (null: booked nowhere, so only rule (c) can prove them).
 */
export async function splitReturnedProductsByProof(
  client: ProofReader,
  params: {
    orderId: string
    warehouseId: string | null
    productIds: readonly string[]
    /**
     * The units this refund returns, per product. When given, rule (c) is quantity-aware: a product is proven by the log only when the logged
     * units not already drawn on by earlier refunds cover them (loggedWmsReturnUnitsAvailable). A booking into a proof warehouse proves
     * the whole product on its own. Absent: any logged row proves the product (the old, presence-only reading).
     */
    quantities?: ReadonlyMap<string, DecimalInput>
    /** The refund being judged, so it does not count its own units against the log. */
    refundId?: string
  },
): Promise<ReturnedProductsByProof> {
  const productIds = [...new Set(params.productIds.filter(Boolean))]
  const proven = new Map<string, PhysicalReturnProofBasis>()
  if (productIds.length === 0) return { proven, unproven: [] }

  const warehouse = params.warehouseId
    ? await client.warehouse.findUnique({ where: { id: params.warehouseId }, select: { code: true, name: true, type: true } })
    : null
  const bookingBasis = warehouse ? warehouseBookingProofBasis(warehouse) : null
  let wmsLogged = new Set<string>()
  if (!bookingBasis) {
    if (params.quantities) {
      const available = await loggedWmsReturnUnitsAvailable(client, { orderId: params.orderId, productIds, excludeRefundId: params.refundId })
      wmsLogged = new Set(productIds.filter((productId) => {
        const units = available.get(productId) ?? toDecimal(0)
        const wanted = toDecimal(params.quantities?.get(productId) ?? 0)
        return units.gt(0) && units.gte(wanted)
      }))
    } else {
      wmsLogged = await productsWithLoggedWmsReturn(client, { orderId: params.orderId, productIds })
    }
  }

  const unproven: string[] = []
  for (const productId of productIds) {
    const verdict = physicalReturnProof({ bookedInto: bookingBasis ? warehouse : null, wmsReturnLogged: wmsLogged.has(productId) })
    if (verdict.proven) proven.set(productId, verdict.basis)
    else unproven.push(productId)
  }
  return { proven, unproven }
}
