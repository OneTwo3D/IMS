import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A payment shortfall recorded between candidate selection and the create claim must stop the create.
 * The selection-time fence (create-eligibility) is a statement about the past; the claim re-proves it under the order's row lock.
 * Real Postgres; gated behind RUN_DB_CONCURRENCY_TESTS=1. No warehouse is contacted: only the claim is exercised.
 */
test(
  'create claim: a shortfall recorded after selection refuses the claim and writes no link',
  { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' },
  async () => {
    config({ path: '.env.local', quiet: true })
    config({ quiet: true })
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
    const { db } = await import('../../lib/db/index.ts')
    const { createPrismaWmsOrderPushPort } = await import('../../lib/domain/wms/order-push-sweep.ts')
    const port = createPrismaWmsOrderPushPort()

    const make = () => db.salesOrder.create({
      data: {
        orderNumber: `shortfall-claim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        status: 'PROCESSING', paidAt: new Date(),
        subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      },
      select: { id: true },
    })
    const control = await make()
    const shortfall = await make()
    const extra: string[] = []
    try {
      // Control: an eligible order with no shortfall is claimed (so the refusal below is the shortfall, not the setup).
      assert.equal(await port.claimForCreate(control.id, 'mintsoft', new Date()), 'CLAIMED')

      // The shortfall lands AFTER selection (the order was eligible when picked) and BEFORE the claim.
      await db.salesOrder.update({ where: { id: shortfall.id }, data: { paymentRemovedForeign: '4.00' } })
      assert.equal(await port.claimForCreate(shortfall.id, 'mintsoft', new Date()), 'SKIPPED')
      assert.equal(await db.wmsOrderPushLink.count({ where: { orderId: shortfall.id } }), 0, 'no link, so nothing is pushed')

      // Cleared shortfall: claimable again.
      await db.salesOrder.update({ where: { id: shortfall.id }, data: { paymentRemovedForeign: null } })
      assert.equal(await port.claimForCreate(shortfall.id, 'mintsoft', new Date()), 'CLAIMED')

      // A FULL payment reversal clears paidAt AND the shortfall together: the shortfall check alone would miss it.
      const reversed = await make()
      extra.push(reversed.id)
      await db.salesOrder.update({ where: { id: reversed.id }, data: { paidAt: null, paymentRemovedForeign: null } })
      assert.equal(await port.claimForCreate(reversed.id, 'mintsoft', new Date()), 'SKIPPED')
      assert.equal(await db.wmsOrderPushLink.count({ where: { orderId: reversed.id } }), 0)

      // Fully refunded after selection: also refused by the shared fences.
      const refunded = await make()
      extra.push(refunded.id)
      await db.salesOrder.update({ where: { id: refunded.id }, data: { refundStatus: 'FULL' } })
      assert.equal(await port.claimForCreate(refunded.id, 'mintsoft', new Date()), 'SKIPPED')
    } finally {
      await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: [control.id, shortfall.id, ...extra] } } })
      await db.salesOrder.deleteMany({ where: { id: { in: [control.id, shortfall.id, ...extra] } } })
    }
  },
)
