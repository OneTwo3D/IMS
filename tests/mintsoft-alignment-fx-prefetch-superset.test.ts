import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// stock-sync opens the shared client at import; the reader is injected, so a stub is all it needs.
mock.module('@/lib/db', { namedExports: { db: {} } })

/**
 * The per-event FX prefetch is an UNLOCKED read that runs before the locked candidate discovery. It must be a
 * superset of what discovery can later keep: an ASN claimed for a remote create in between (CREATE_PENDING with
 * remoteCreateAttemptedAt unset -> set) is a candidate at discovery time, so its purchase order must already be
 * in the prefetch or the foreign-currency alignment is refused for want of an FX check.
 */

type AsnState = { status: string; remoteCreateAttemptedAt: Date | null }

/** Minimal reader: applies the `asn` where of the line-map query (closedAt, plus the optional NOT clause) to one seeded ASN. */
function readerFor(asn: () => AsnState) {
  return {
    wmsAsnLineMap: {
      findMany: async (args: { where: { asn: { NOT?: { status: string; remoteCreateAttemptedAt: null } } } }) => {
        const not = args.where.asn.NOT
        const state = asn()
        const excluded = not !== undefined && state.status === not.status && state.remoteCreateAttemptedAt === not.remoteCreateAttemptedAt
        return excluded ? [] : [{ sourceLineId: 'pol-1', expectedQty: '10', qtyAccountedViaSnapshot: '0', lastProcessedReceivedQty: '0' }]
      },
    },
    purchaseOrderLine: {
      findMany: async () => [{ poId: 'po-1', qty: '10', qtyReceived: '0', po: { status: 'PO_SENT' } }],
    },
  } as never
}

test('prefetch covers an ASN claimed between the prefetch and the locked discovery', async () => {
  const { alignmentPurchaseOrderIds } = await import('../lib/connectors/mintsoft/sync/stock-sync')
  const asn: AsnState = { status: 'CREATE_PENDING', remoteCreateAttemptedAt: null }
  const reader = readerFor(() => asn)
  const prefetched = await alignmentPurchaseOrderIds({ warehouseId: 'wh-1' }, 'prod-1', reader)
  // The race: the creator claims the ASN after the prefetch, so locked discovery now keeps it as a candidate.
  asn.remoteCreateAttemptedAt = new Date()
  const atDiscovery = await alignmentPurchaseOrderIds({ warehouseId: 'wh-1' }, 'prod-1', reader)
  assert.deepEqual(atDiscovery, ['po-1'])
  for (const poId of atDiscovery) assert.ok(prefetched.includes(poId), `candidate order ${poId} missing from the FX prefetch`)
})
