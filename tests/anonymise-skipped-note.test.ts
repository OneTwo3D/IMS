import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The operator is told how many order email addresses were NOT sent to the storefront, in the success result AND in the failure result of Anonymise (a number only, no address).
 * The cluster erasure and the storefront step are replaced by fakes; the action's own message assembly is what is under test.
 */
const state = { skipped: 0, accounts: 0, cluster: { success: true } as { success: boolean; error?: string } }

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_rethrow: () => {} } })
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {} } })
mock.module('@/lib/auth/server', { namedExports: { requireInternalUser: async () => ({ user: { id: 'u1' } }), requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/domain/erasure/storefront-erasure', {
  namedExports: {
    createStorefrontErasureStep: () => ({ run: async () => null, verdictFor: () => undefined, summary: { mode: 'storefront', requestIds: [41], replayed: 0, retained: [], skippedAddresses: state.skipped, skippedAccounts: state.accounts } }),
  },
})
mock.module('@/lib/domain/erasure/cluster-erasure', {
  namedExports: {
    eraseCustomerClusterPersonalData: async () => (state.cluster.success
      ? { success: true, requestId: 'r', erasedCustomerIds: ['c1'], warehouse: { linkedOrders: 0, despatched: 0, open: 0, cancelled: 0, notPushed: 0, ambiguous: 0, merged: 0, openOrders: [], ambiguousOrders: [] } }
      : { success: false, error: 'It stopped.', erasedCustomerIds: [] }),
    emailChangeRefusedByOpenErasure: async () => false,
    EMAIL_EDIT_REFUSED_ERROR: 'x',
    CONTACT_CHANGED_ERROR: 'x',
    CSV_CONTACT_CHANGED_NOTE: 'x',
  },
})

test('Anonymise says how many order email addresses were not sent, on success and on failure, and says nothing when none were skipped', async () => {
  const { anonymiseCustomer } = await import('@/app/actions/customers')

  state.cluster = { success: true }
  state.skipped = 2
  const ok = await anonymiseCustomer('c1', ['c1'])
  assert.equal(ok.success, true)
  assert.match(ok.warning ?? '', /2 other email addresses on this customer's orders were not sent to the storefront/)
  assert.match(ok.warning ?? '', /by hand in WP admin/)

  state.cluster = { success: false, error: 'It stopped.' }
  state.skipped = 1
  const failed = await anonymiseCustomer('c1', ['c1'])
  assert.equal(failed.success, false)
  assert.match(failed.error ?? '', /It stopped\./)
  assert.match(failed.error ?? '', /1 other email address on this customer's orders was not sent to the storefront/)

  state.skipped = 0
  state.accounts = 2
  const accounts = await anonymiseCustomer('c1', ['c1'])
  assert.equal(accounts.success, false)
  assert.match(accounts.error ?? '', /2 storefront accounts on this customer's orders were not erased/)
  state.cluster = { success: true }
  const accountsOk = await anonymiseCustomer('c1', ['c1'])
  assert.match(accountsOk.warning ?? '', /2 storefront accounts on this customer's orders were not erased/)

  state.cluster = { success: true }
  state.skipped = 0
  state.accounts = 0
  const none = await anonymiseCustomer('c1', ['c1'])
  assert.doesNotMatch(none.warning ?? '', /not sent to the storefront/)
})
