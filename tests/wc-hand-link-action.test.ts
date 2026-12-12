import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The link action needs BOTH the sync permission (with a fresh sign-in) and the sales-order write permission (`sales.create`, the one editing an order
 * takes). Either one missing refuses before anything is read or written. The authorisation helpers are doubles; the action and the linker are shipped code.
 */

const granted = new Set<string>()
const touched: string[] = []

class Denied extends Error {}
const requirePermission = async (permission: string) => { if (!granted.has(permission)) throw new Denied(`Forbidden: missing permission ${permission}`); return { user: { id: 'u1' } } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission,
    requireFreshPermission: requirePermission,
    requireFreshAdmin: requirePermission,
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/connectors/woocommerce/sync/order-admission', {
  namedExports: {
    isWcAdmissionRefusalPayload: () => false,
    wcBlockedOrderQueueWhere: () => ({}),
    linkHandMadeOrderToWcRefusal: async () => { touched.push('link'); return { success: true, orderId: 'so', externalOrderNumber: '1' } },
    previewHandLinkToWcRefusal: async () => { touched.push('preview'); return { success: false, error: 'x' } },
  },
})

test('the link and its preview refuse without the sales-order write permission, and without the sync permission, before touching anything', async () => {
  const { linkHandMadeOrderToBlockedWcOrder, previewHandMadeOrderLink } = await import('@/app/actions/sync-exceptions')
  for (const have of [[], ['sync'], ['sales.create']]) {
    granted.clear(); have.forEach((p) => granted.add(p)); touched.length = 0
    await assert.rejects(() => linkHandMadeOrderToBlockedWcOrder('row', 'so'), /Forbidden/, `link with ${have.join(',') || 'nothing'}`)
    await assert.rejects(() => previewHandMadeOrderLink('row', 'so'), /Forbidden/, `preview with ${have.join(',') || 'nothing'}`)
    assert.deepEqual(touched, [])
  }
  granted.add('sync'); granted.add('sales.create')
  assert.deepEqual(await linkHandMadeOrderToBlockedWcOrder('row', 'so'), { success: true })
  assert.deepEqual(touched, ['link'])
})
