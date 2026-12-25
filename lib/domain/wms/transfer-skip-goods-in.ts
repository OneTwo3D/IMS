import type { Prisma } from '@/app/generated/prisma/client'

/**
 * "Book only, no goods-in notice" on a stock transfer (`stock_transfers.skipWmsGoodsIn`).
 *
 * The case: a warehouse system keeps returned units in a location type that it excludes from its own sellable stock (the binding's returns
 * warehouse, "Returns go to"). When the warehouse moves them back to a pick location, the system's stock rises while IMS still holds the
 * units in the returns warehouse. The operator books the same move in IMS as an ordinary transfer, returns warehouse -> bound warehouse. The
 * units are already physically in the destination system, so raising a goods-in notice (ASN) for them would be spurious.
 *
 * The flag is therefore allowed ONLY for that pair: the destination is the warehouse of an active binding and the source is that same binding's
 * returns warehouse. Everything else is refused. The flag changes nothing about the stock and cost movement (dispatch and receipt are the
 * ordinary transfer code); it only stops the ASN producers.
 */

export const SKIP_WMS_GOODS_IN_REFUSAL =
  "\"Book only, no goods-in notice\" is only available when the destination is a warehouse synced by a warehouse system and the source is that system's returns warehouse (Returns go to)."

export const SKIP_WMS_GOODS_IN_ASN_REFUSAL =
  'This transfer was booked without a goods-in notice (the units are already in the destination warehouse system), so no ASN can be created for it.'

type Client = Pick<Prisma.TransactionClient, 'externalWmsBinding'>

/** Null when the (source, destination) pair qualifies for the flag; otherwise the refusal text. Connector-neutral: any active binding counts. */
export async function validateSkipWmsGoodsIn(
  client: Client,
  input: { fromWarehouseId: string; toWarehouseId: string },
): Promise<string | null> {
  if (input.fromWarehouseId === input.toWarehouseId) return SKIP_WMS_GOODS_IN_REFUSAL
  const binding = await client.externalWmsBinding.findFirst({
    where: {
      warehouseId: input.toWarehouseId,
      returnsWarehouseId: input.fromWarehouseId,
      active: true,
      connection: { active: true },
    },
    select: { id: true },
  })
  return binding ? null : SKIP_WMS_GOODS_IN_REFUSAL
}

/** Every qualifying (source -> destination) pair, for the new-transfer form to decide when to show the checkbox. */
export async function listSkipWmsGoodsInPairs(
  client: Client,
): Promise<Array<{ fromWarehouseId: string; toWarehouseId: string }>> {
  const bindings = await client.externalWmsBinding.findMany({
    where: { active: true, returnsWarehouseId: { not: null }, connection: { active: true } },
    select: { warehouseId: true, returnsWarehouseId: true },
  })
  const pairs: Array<{ fromWarehouseId: string; toWarehouseId: string }> = []
  for (const binding of bindings) {
    if (!binding.returnsWarehouseId || binding.returnsWarehouseId === binding.warehouseId) continue
    pairs.push({ fromWarehouseId: binding.returnsWarehouseId, toWarehouseId: binding.warehouseId })
  }
  return pairs
}

/** Which of these transfers carry the flag (the ASN facade blocks creation for them). */
export async function findSkipWmsGoodsInTransferIds(
  client: Pick<Prisma.TransactionClient, 'stockTransfer'>,
  transferIds: string[],
): Promise<Set<string>> {
  if (transferIds.length === 0) return new Set()
  const rows = await client.stockTransfer.findMany({
    where: { id: { in: transferIds }, skipWmsGoodsIn: true },
    select: { id: true },
  })
  return new Set(rows.map((row) => row.id))
}
