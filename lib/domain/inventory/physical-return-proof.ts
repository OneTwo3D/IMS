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
 * A booking made AUTOMATICALLY by the storefront refund sync into the default return warehouse is a bare refund quantity, not (a) or (b): `automaticBooking` judges it as booked nowhere.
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
import { LOGGED_WMS_RETURN_ROW_FILTER, bookingKey, isLoggedWmsReturnRow, loadReturnParcelLedger } from '@/lib/domain/inventory/return-parcel-ledger'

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

export { LOGGED_WMS_RETURN_ROW_FILTER, isLoggedWmsReturnRow }

/**
 * Rule (c), QUANTITY-AWARE, through the shared parcel ledger (return-parcel-ledger.ts): how many logged parcel units are ASSIGNED to this refund's
 * restock-at-once booking? A logged return of 1 unit proves ONE refunded unit, never two refunds' units.
 *
 * The ledger shares each logged, non-dismissed, non-adopted parcel of the order and product out to the claimants in ONE fixed order (oldest claimant
 * first): every restock-at-once refund's booking (whatever warehouse it went into, so even a booking into quarantine uses up its own parcel) and every
 * return document's received and open units (whatever warehouse the refund was aimed at). The panel, the write-off and the arrival read the same
 * ledger, so a parcel can never prove this refund here and a document there. A refund absent from the order (deleted) is assigned nothing.
 * Returns the assigned units per product (0 when none).
 */
export async function loggedWmsReturnUnitsAvailable(
  client: ProofReader,
  params: { orderId: string; productIds: readonly string[]; refundId: string; quantities: ReadonlyMap<string, DecimalInput> },
): Promise<Map<string, Decimal>> {
  const ids = [...new Set(params.productIds.filter(Boolean))]
  const out = new Map<string, Decimal>()
  if (ids.length === 0) return out
  const ledger = await loadReturnParcelLedger(client, { orderIds: [params.orderId], productIds: ids, judged: { refundId: params.refundId, quantities: params.quantities } })
  for (const productId of ids) {
    // A refund with a return document is judged by that document, never by this booking reading: hold.
    out.set(productId, ledger.judgedKnown && !ledger.judgedHasDocument ? (ledger.bookings.get(bookingKey(params.refundId, productId)) ?? toDecimal(0)) : toDecimal(0))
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
    /** The units this refund returns, per product. Rule (c) is quantity-aware: a product is proven by the log only when the parcel units the ledger assigned to THIS refund cover them. A booking into a proof warehouse proves the whole product on its own. */
    quantities: ReadonlyMap<string, DecimalInput>
    /** The refund being judged: it takes its place among the order's claimants in the ledger. */
    refundId: string
    /**
     * The booking was made AUTOMATICALLY by a storefront refund sync (the refund quantity alone put the units into the default return warehouse). A refund quantity is
     * never proof of a physical return (owner rule, "Refund quantity is not proof"): such a booking is judged as booked NOWHERE, whatever that warehouse's type, so only
     * a logged Fulfillable return (rule c) can prove it. A deliberate booking by an operator into a quarantine or Restock warehouse still proves (rules a, b).
     */
    automaticBooking?: boolean
  },
): Promise<ReturnedProductsByProof> {
  const productIds = [...new Set(params.productIds.filter(Boolean))]
  const proven = new Map<string, PhysicalReturnProofBasis>()
  if (productIds.length === 0) return { proven, unproven: [] }

  const warehouse = params.warehouseId
    ? await client.warehouse.findUnique({ where: { id: params.warehouseId }, select: { code: true, name: true, type: true } })
    : null
  const bookingBasis = warehouse && !params.automaticBooking ? warehouseBookingProofBasis(warehouse) : null
  let wmsLogged = new Set<string>()
  if (!bookingBasis) {
    const assigned = await loggedWmsReturnUnitsAvailable(client, { orderId: params.orderId, productIds, refundId: params.refundId, quantities: params.quantities })
    wmsLogged = new Set(productIds.filter((productId) => {
      const units = assigned.get(productId) ?? toDecimal(0)
      const wanted = toDecimal(params.quantities.get(productId) ?? 0)
      return units.gt(0) && units.gte(wanted)
    }))
  }

  const unproven: string[] = []
  for (const productId of productIds) {
    const verdict = physicalReturnProof({ bookedInto: bookingBasis ? warehouse : null, wmsReturnLogged: wmsLogged.has(productId) })
    if (verdict.proven) proven.set(productId, verdict.basis)
    else unproven.push(productId)
  }
  return { proven, unproven }
}
