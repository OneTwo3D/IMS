import type { WmsAsnRef } from '@/lib/connectors/wms/types'
import { liveMintsoftBookedInAsnRef } from '@/tests/helpers/live-mintsoft-asn-ref'

/**
 * The warehouse's view of a seeded ASN as a value, for tests that stand in for the read-only ASN GET.
 * `bookedByAsn` overrides the booked quantity (keyed by external ASN id); otherwise the warehouse AGREES with IMS
 * (booked = what IMS recorded). Single-line ASNs only, which is what the close-short tests seed. No network.
 */
export async function remoteAsnFromDb(
  externalAsnId: string,
  bookedByAsn?: Map<string, number>,
): Promise<WmsAsnRef | null> {
  const { db } = await import('@/lib/db')
  const asn = await db.wmsAsnMap.findUnique({
    where: { connector_externalAsnId: { connector: 'mintsoft', externalAsnId } }, // wms-connector-boundary-ok: a test fixture lookup
    select: { lines: { select: { externalAsnLineId: true, sourceLineId: true, sku: true, expectedQty: true, lastProcessedReceivedQty: true } } },
  })
  const line = asn?.lines[0]
  if (!line) return null
  const ref = liveMintsoftBookedInAsnRef({
    externalAsnId,
    externalLineId: line.externalAsnLineId,
    sourceLineId: line.sourceLineId,
    sku: line.sku,
    expectedQty: Number(line.expectedQty),
    bookedQty: bookedByAsn?.get(externalAsnId) ?? Number(line.lastProcessedReceivedQty),
  })
  return { ...ref, status: 'PARTIALLYBOOKED', raw: null }
}
