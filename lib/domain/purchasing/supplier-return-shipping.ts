import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'

/**
 * WHETHER A BOOKED SUPPLIER RETURN HAS BEEN POSTED. Recording only: the stock left when the return was booked, so nothing here
 * moves stock, changes a quantity or queues a posting.
 *
 * Every change names the returns of ONE supplier and is all or nothing: the state it starts from is in the UPDATE's own
 * condition, so of two people changing the same returns at once the database lets one through and the other is refused whole.
 */

export const SUPPLIER_RETURN_SELECTION_CAP = 50
export const SHIPPING_TEXT_MAX_LENGTH = 100
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export class SupplierReturnShippingRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SupplierReturnShippingRefusal'
  }
}

/** The ids of a selection: well formed, without repeats, between 1 and the cap. */
export function parseSupplierReturnIds(ids: unknown): { ids: string[] } | { error: string } {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id))) return { error: 'Invalid selection of returns.' }
  const unique = [...new Set(ids as string[])]
  if (unique.length === 0) return { error: 'Select at least one return.' }
  if (unique.length > SUPPLIER_RETURN_SELECTION_CAP) return { error: `Select no more than ${SUPPLIER_RETURN_SELECTION_CAP} returns at a time.` }
  return { ids: unique }
}

function shippingText(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new SupplierReturnShippingRefusal(`Invalid ${label}.`)
  const text = value.trim()
  if (text.length > SHIPPING_TEXT_MAX_LENGTH) throw new SupplierReturnShippingRefusal(`The ${label} is longer than ${SHIPPING_TEXT_MAX_LENGTH} characters.`)
  return text || null
}

export type ShippingDetails = { carrier?: unknown; trackingNumber?: unknown }

export type ChangedSupplierReturn = {
  id: string
  reference: string | null
  poId: string
  poReference: string
  /** As it was before this change. */
  previous: { carrier: string | null; trackingNumber: string | null }
}

type Change =
  | { kind: 'ship'; userId: string; details: ShippingDetails }
  | { kind: 'unship' }
  | { kind: 'tracking'; details: ShippingDetails }

export async function changeSupplierReturnShipping(rawIds: unknown, change: Change): Promise<ChangedSupplierReturn[]> {
  const parsed = parseSupplierReturnIds(rawIds)
  if ('error' in parsed) throw new SupplierReturnShippingRefusal(parsed.error)
  const { ids } = parsed
  const details = change.kind === 'unship'
    ? { carrier: null, trackingNumber: null }
    : { carrier: shippingText(change.details.carrier, 'carrier'), trackingNumber: shippingText(change.details.trackingNumber, 'tracking number') }
  const from = change.kind === 'ship' ? 'AWAITING_SHIPMENT' : 'SHIPPED'
  const data: Prisma.PurchaseReturnUpdateManyMutationInput =
    change.kind === 'ship' ? { state: 'SHIPPED', shippedAt: new Date(), shippedById: change.userId, ...details }
      : change.kind === 'unship' ? { state: 'AWAITING_SHIPMENT', shippedAt: null, shippedById: null, ...details }
        : details

  return db.$transaction(async (tx) => {
    // In id order, so two overlapping selections wait for each other instead of deadlocking.
    await tx.$queryRaw`SELECT id FROM purchase_returns WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
    const found = await tx.purchaseReturn.findMany({
      where: { id: { in: ids } },
      select: { id: true, reference: true, poId: true, carrier: true, trackingNumber: true, po: { select: { reference: true, supplierId: true } } },
      orderBy: { id: 'asc' },
    })
    if (found.length !== ids.length) throw new SupplierReturnShippingRefusal('A selected return no longer exists. Reload the page.')
    if (new Set(found.map((row) => row.po.supplierId)).size > 1) {
      throw new SupplierReturnShippingRefusal('Select returns of one supplier only. Nothing was changed.')
    }
    const updated = await tx.purchaseReturn.updateMany({ where: { id: { in: ids }, state: from }, data })
    if (updated.count !== ids.length) {
      // Throwing rolls back the ones that did match.
      throw new SupplierReturnShippingRefusal(change.kind === 'ship'
        ? 'A selected return is not waiting to be shipped (it may have just been marked). Nothing was changed: reload the page.'
        : 'A selected return is not marked as shipped. Nothing was changed: reload the page.')
    }
    return found.map((row) => ({
      id: row.id,
      reference: row.reference,
      poId: row.poId,
      poReference: row.po.reference,
      previous: { carrier: row.carrier, trackingNumber: row.trackingNumber },
    }))
  })
}
