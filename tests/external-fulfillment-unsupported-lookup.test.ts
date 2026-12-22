/**
 * A warehouse whose order lookup names a storefront this build does not ship is a configuration fault, and is refused as one, not as
 * "order not found". The refusal stays retryable, so correcting the connection lets the next attempt through. Mocked: no database.
 */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const state = { configured: null as string | null, linked: [] as string[], activity: [] as Array<{ action: string }> }

mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: { action: string }) => { state.activity.push(entry) }, logActivityPersisted: async () => true } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      wmsConnection: { findFirst: async () => ({ orderLookupConnector: state.configured }) },
      shoppingOrderLink: {
        findMany: async () => state.linked.map((connector) => ({ connector })),
        findFirst: async () => null,
      },
    },
  },
})

async function load() {
  return import('@/lib/fulfillment/external-fulfillment')
}

for (const [from, configured, linked] of [['the warehouse connection', 'shopify', []], ['the order links', null, ['shopify']]] as const) {
  test(`an unsupported storefront named by ${from}: its own refusal, retryable, and the lookup still answers no order`, async () => {
    state.configured = configured
    state.linked = [...linked]
    state.activity = []
    const { applyExternalFulfillmentUpdate, resolveOrderForExternalFulfillment, externalFulfillmentRefusalAwaitsRefunds } = await load()
    const result = await applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { externalOrderNumber: '1001' }, targetShipmentStatus: 'SHIPPED' })
    assert.equal(result.success, false)
    if (result.success) return
    assert.equal(result.refusal, 'order_lookup_connector_unsupported')
    assert.equal(result.permanent, false)
    assert.equal(externalFulfillmentRefusalAwaitsRefunds(result.refusal), false)
    assert.match(result.error, /shopify, which this build does not ship/)
    assert.equal(await resolveOrderForExternalFulfillment('mintsoft', { externalOrderNumber: '1001' }), null)
    assert.ok(state.activity.some((entry) => entry.action === 'external_fulfillment_order_lookup_unsupported'))
  })
}

test('CONTROL: a supported storefront with no such order is still order_not_found', async () => {
  state.configured = 'woocommerce'
  state.linked = []
  const { applyExternalFulfillmentUpdate } = await load()
  const result = await applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { externalOrderNumber: '1001' }, targetShipmentStatus: 'SHIPPED' })
  assert.equal(result.success, false)
  if (!result.success) assert.equal(result.refusal, 'order_not_found')
})
