import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { buildHeldUnknownAsnEventDiscardData, buildHeldUnknownAsnEventWhere } from '@/lib/domain/wms/exception-inbox'

export type HeldUnknownAsnDiscardOutcome =
  | { kind: 'discarded'; connector: string; externalEventId: string; externalAsnId: string | null }
  | { kind: 'asn_known'; externalAsnId: string }
  | { kind: 'not_held' }

/**
 * Discard a held unknown-ASN event in ONE transaction: the event row is locked (the booked-in processor locks the same row first thing, so a processor
 * already working it finishes before this reads, and one that starts later sees DISCARDED), the ASN map is checked under that lock, and only then the
 * compare-and-set on the held shape runs. A mapping that commits in the few milliseconds between the check and the commit of this transaction
 * is still possible (the map is not locked); such an event is recovered with Re-check on the mapped ASN, which ignores the discarded row and books the delta
 * afresh. Writes nothing outside IMS.
 */
export async function discardHeldUnknownAsnEventRow(id: string, client: { $transaction: typeof db.$transaction } = db): Promise<HeldUnknownAsnDiscardOutcome> {
  return client.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM wms_inbound_receipt_events WHERE id = ${id} FOR UPDATE`
    const event = await tx.wmsInboundReceiptEvent.findUnique({ where: { id }, select: { connector: true, externalEventId: true, externalAsnId: true } })
    if (!event) return { kind: 'not_held' as const }
    if (event.externalAsnId) {
      const mapped = await tx.wmsAsnMap.findUnique({ where: { connector_externalAsnId: { connector: event.connector, externalAsnId: event.externalAsnId } }, select: { id: true } })
      if (mapped) return { kind: 'asn_known' as const, externalAsnId: event.externalAsnId }
    }
    const updated = await tx.wmsInboundReceiptEvent.updateMany({ where: buildHeldUnknownAsnEventWhere(id), data: buildHeldUnknownAsnEventDiscardData() })
    if (updated.count === 0) return { kind: 'not_held' as const }
    return { kind: 'discarded' as const, connector: event.connector, externalEventId: event.externalEventId, externalAsnId: event.externalAsnId }
  })
}
