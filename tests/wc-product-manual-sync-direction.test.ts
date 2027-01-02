import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** Sync Products Now imports FROM WooCommerce, so both of its server doors refuse it when IMS is the product master. */
const state = { direction: undefined as string | undefined, started: 0 }

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: {
        findUnique: async ({ where }: { where: { key: string } }) =>
          where.key === 'wc_sync_product_direction' && state.direction !== undefined ? { key: where.key, value: state.direction } : null,
      },
    },
  },
})
mock.module('@/lib/auth/server', { namedExports: { requireApiAdmin: async () => ({ user: { role: 'ADMIN' } }) } })
mock.module('@/lib/connectors/woocommerce/sync/product-sync', {
  namedExports: { startManualWcProductSync: async () => { state.started++ }, getManualWcProductSyncProgress: async () => ({}) },
})

for (const [direction, allowed] of [['to_wc', false], ['sideways', false], ['from_wc', true], ['both', true], [undefined, true]] as const) {
  test(`manual product sync with direction ${direction ?? 'unset'} ${allowed ? 'starts' : 'is refused'}`, async () => {
    const { POST } = await import('@/app/api/shopping/manual-sync/route')
    state.direction = direction
    state.started = 0
    const response = await POST(new Request('https://ims.example.com/api/shopping/manual-sync', {
      method: 'POST', body: JSON.stringify({ connector: 'woocommerce', type: 'products' }),
    }) as never)
    assert.equal(state.started, allowed ? 1 : 0)
    assert.equal(response.status, allowed ? 200 : 409)
    if (!allowed) assert.match((await response.json() as { error: string }).error, /IMS is the product master/)
  })
}
