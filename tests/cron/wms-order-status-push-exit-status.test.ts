import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { cronOutcome } from '../../lib/ops/cron-outcomes.ts'
import { OutboundWriteHeldError } from '../../lib/security/outbound-write-grant.ts'

/**
 * The storefront status push of the WMS order status sweep: with no runnable storefront connector (plugin off, a state chosen on purpose) nothing is
 * pushed and nothing is an error; a runnable connector that fails is an error (500); a hold-refused push is held (200).
 */

process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

const state = { stamps: 0, held: false, runnable: [] as string[], pushError: null as string | null, pushes: 0, orderCount: 1, errorFor: null as ((call: number) => string | null) | null }

mock.module('@/lib/integration-plugins', { namedExports: { getIntegrationPluginState: async () => ({ mintsoft: true }) } })
mock.module('@/lib/connectors/wms/types', { namedExports: { WMS_CONNECTOR_IDS: ['mintsoft'] } })
mock.module('@/lib/connectors/wms/order-lookup', { namedExports: { resolveWmsOrderLookupConnector: async () => ({ kind: 'one', connector: 'woocommerce' }) } })
mock.module('@/lib/connectors/wms/registry', {
  namedExports: {
    getWmsConnectorDef: () => ({ label: 'Mintsoft' }),
    getWmsConnector: () => ({
      fetchOrderStatus: async () => ({
        externalOrderId: 'm1', externalOrderNumber: 'SO-1', status: 'Despatched', statusLabel: 'Despatched', isSplit: false, partCount: null,
        isMerged: false, mergedOrderNumbers: [], deepLinkUrl: null, tracking: [],
      }),
    }),
  },
})
mock.module('@/lib/shopping', {
  namedExports: {
    listRunnableShoppingConnectorIds: async () => state.runnable,
    wmsOrderStatusPushHeld: async () => state.held,
    pushWmsOrderStatusToShopping: async () => {
      state.pushes += 1
      const error = state.errorFor ? state.errorFor(state.pushes) : state.pushError
      return error ? { success: false, error } : { success: true }
    },
  },
})
mock.module('@/lib/domain/sales/allocation-service', { namedExports: { lockSalesOrder: async () => undefined } })
const dbMock = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(dbMock),
  setting: { upsert: async () => { state.stamps += 1; return {} } },
  salesOrder: {
    count: async () => 0,
    findMany: async () => Array.from({ length: state.orderCount }, (_, index) => ({ id: `order-${index + 1}`, shoppingLinks: [{ externalOrderNumber: `SO-${index + 1}` }], wmsOrderStatus: null })),
    findUnique: async () => ({ erasedAt: null }),
  },
  wmsOrderPushLink: { updateMany: async () => ({ count: 0 }) },
  wmsOrderStatusSnapshot: { findUnique: async () => null, update: async () => ({}), upsert: async ({ create }: { create: Record<string, unknown> }) => create },
}
mock.module('@/lib/db', { namedExports: { db: dbMock } })

const run = async () => {
  state.pushes = 0
  const { runWmsOrderStatusSweep } = await import('@/lib/domain/wms/order-status-sweep')
  return runWmsOrderStatusSweep()
}

test('no runnable storefront connector: nothing is pushed, nothing is an error, the run is not a failure', async () => {
  state.runnable = []
  state.pushError = 'No runnable shopping connector configured'
  const result = await run()
  assert.equal(state.pushes, 0)
  assert.equal(result.errors, undefined)
  assert.equal(result.pushSkipped, 1)
  assert.equal(cronOutcome('wms-order-status', result as never), 'ok')
})

test('a runnable connector whose push fails is an error and fails the run; a hold-refused push is held', async () => {
  state.runnable = ['woocommerce']
  state.pushError = 'WooCommerce: WC API error: 500 boom'
  const failed = await run()
  assert.equal(state.pushes, 1)
  assert.deepEqual(failed.errors, ['WooCommerce: WC API error: 500 boom'])
  assert.equal(cronOutcome('wms-order-status', failed as never), 'failed')

  state.pushError = new OutboundWriteHeldError(
    { connector: 'woocommerce', code: 'no_grant', method: 'PUT', target: 'https://shop.example.test/wp-json/wc/v3/orders/1', granted: null, attempted: null, basis: 'test' },
    0,
  ).message
  assert.equal(cronOutcome('wms-order-status', (await run()) as never), 'held')

  state.pushError = null
  assert.equal(cronOutcome('wms-order-status', (await run()) as never), 'ok')
})

test('twenty held pushes followed by one genuine failure answers failed: the error list is cut for display, the counts cover the whole batch', async () => {
  const held = new OutboundWriteHeldError(
    { connector: 'woocommerce', code: 'no_grant', method: 'PUT', target: 'https://shop.example.test/wp-json/wc/v3/orders/1', granted: null, attempted: null, basis: 'test' },
    0,
  ).message
  state.runnable = ['woocommerce']
  state.orderCount = 21
  state.errorFor = (call) => (call <= 20 ? held : 'WooCommerce: WC API error: 500 boom')
  try {
    const result = await run()
    assert.equal(result.errors?.length, 20, 'the listed texts are cut at 20, so the genuine one is not in them')
    assert.ok(result.errors?.every((text) => text === held))
    assert.equal(result.pushHeld, 20)
    assert.equal(result.pushFailures, 1)
    assert.equal(cronOutcome('wms-order-status', result as never), 'failed')

    state.errorFor = () => held
    const onlyHeld = await run()
    assert.equal(onlyHeld.pushFailures, undefined)
    assert.equal(cronOutcome('wms-order-status', onlyHeld as never), 'held')
  } finally {
    state.errorFor = null
    state.orderCount = 1
  }
})

test('under the producer hold the push is skipped for every order, one summary line is logged, and the read stamp still advances', async () => {
  state.runnable = ['woocommerce']
  state.held = true
  state.orderCount = 3
  state.stamps = 0
  const info = mock.method(console, 'info', () => {})
  try {
    const result = await run()
    assert.equal(state.pushes, 0, 'no push is attempted while held')
    assert.equal(result.errors, undefined)
    assert.equal(result.failed, 0)
    assert.equal(state.stamps, 1, 'the read-sync last-success stamp is written exactly as without a hold')
    assert.equal(cronOutcome('wms-order-status', result as never), 'ok')
    const lines = info.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('storefront status updates held'))
    assert.deepEqual(lines, ['[wms-order-status-sweep] 3 storefront status updates held'])
  } finally {
    info.mock.restore()
    state.held = false
    state.orderCount = 1
  }
})
