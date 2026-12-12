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
 * HOW THE RESTOCK WAREHOUSE IS RECOGNISED. Not by a display name alone. A warehouse is the restock warehouse when
 *   - its type is RESTOCK (the existing WarehouseType value, no new column), OR
 *   - its code, or failing that its name, equals (trimmed, case-insensitive) the setting
 *     `physical_return_restock_warehouse` (default "restock").
 * The setting names the warehouse the owner means; set it to the warehouse CODE when the warehouse is not typed
 * RESTOCK. Matching is equality, never "contains".
 *
 * Pure parts first (no database), then the readers that gather the facts for them.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { isQuarantineWarehouseType } from '@/lib/domain/inventory/quarantine-warehouse'

export const PHYSICAL_RETURN_RESTOCK_WAREHOUSE_SETTING = 'physical_return_restock_warehouse'
export const DEFAULT_PHYSICAL_RETURN_RESTOCK_WAREHOUSE = 'restock'
export const RESTOCK_WAREHOUSE_TYPE = 'RESTOCK' as const

export type ProofWarehouse = {
  code: string
  name?: string | null
  type?: string | null
}

export type PhysicalReturnProofBasis = 'quarantine_booking' | 'restock_warehouse_booking' | 'wms_return_logged'

export type PhysicalReturnProof =
  | { proven: true; basis: PhysicalReturnProofBasis }
  | { proven: false; basis: null }

/** The configured restock warehouse name/code, normalised; blank or absent falls back to the default. */
export function normaliseRestockWarehouseSetting(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim().toLowerCase()
  return trimmed === '' ? DEFAULT_PHYSICAL_RETURN_RESTOCK_WAREHOUSE : trimmed
}

/** Is this warehouse the restock warehouse (rule b)? */
export function isRestockWarehouse(warehouse: ProofWarehouse, configured: string | null | undefined): boolean {
  if (warehouse.type === RESTOCK_WAREHOUSE_TYPE) return true
  const want = normaliseRestockWarehouseSetting(configured)
  if (warehouse.code.trim().toLowerCase() === want) return true
  return (warehouse.name ?? '').trim().toLowerCase() === want
}

/** Rules (a) and (b): does a booking into this warehouse prove a physical return? */
export function warehouseBookingProofBasis(
  warehouse: ProofWarehouse,
  configuredRestockWarehouse: string | null | undefined,
): PhysicalReturnProofBasis | null {
  if (isQuarantineWarehouseType(warehouse.type)) return 'quarantine_booking'
  if (isRestockWarehouse(warehouse, configuredRestockWarehouse)) return 'restock_warehouse_booking'
  return null
}

/**
 * THE predicate. Pure. `bookedInto` is the warehouse the units were booked into (null when they were not booked
 * anywhere, e.g. a bare refund quantity); `wmsReturnLogged` is whether a Fulfillable return is logged for them.
 */
export function physicalReturnProof(input: {
  bookedInto: ProofWarehouse | null
  configuredRestockWarehouse: string | null | undefined
  wmsReturnLogged: boolean
}): PhysicalReturnProof {
  if (input.bookedInto) {
    const basis = warehouseBookingProofBasis(input.bookedInto, input.configuredRestockWarehouse)
    if (basis) return { proven: true, basis }
  }
  if (input.wmsReturnLogged) return { proven: true, basis: 'wms_return_logged' }
  return { proven: false, basis: null }
}

type ProofReader = Pick<Prisma.TransactionClient, 'setting' | 'warehouse' | 'wmsReturnsInbox'>

export async function readRestockWarehouseSetting(client: Pick<Prisma.TransactionClient, 'setting'>): Promise<string> {
  const row = await client.setting.findUnique({ where: { key: PHYSICAL_RETURN_RESTOCK_WAREHOUSE_SETTING }, select: { value: true } })
  return normaliseRestockWarehouseSetting(row?.value)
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
      erasedAt: null,
      status: { not: 'DISMISSED' },
    },
    select: { productId: true },
  })
  return new Set(rows.flatMap((row) => (row.productId ? [row.productId] : [])))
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
  params: { orderId: string; warehouseId: string | null; productIds: readonly string[] },
): Promise<ReturnedProductsByProof> {
  const productIds = [...new Set(params.productIds.filter(Boolean))]
  const proven = new Map<string, PhysicalReturnProofBasis>()
  if (productIds.length === 0) return { proven, unproven: [] }

  const configured = await readRestockWarehouseSetting(client)
  const warehouse = params.warehouseId
    ? await client.warehouse.findUnique({ where: { id: params.warehouseId }, select: { code: true, name: true, type: true } })
    : null
  const bookingBasis = warehouse ? warehouseBookingProofBasis(warehouse, configured) : null
  const wmsLogged = bookingBasis ? new Set<string>() : await productsWithLoggedWmsReturn(client, { orderId: params.orderId, productIds })

  const unproven: string[] = []
  for (const productId of productIds) {
    const verdict = physicalReturnProof({ bookedInto: bookingBasis ? warehouse : null, configuredRestockWarehouse: configured, wmsReturnLogged: wmsLogged.has(productId) })
    if (verdict.proven) proven.set(productId, verdict.basis)
    else unproven.push(productId)
  }
  return { proven, unproven }
}
