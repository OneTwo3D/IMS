/**
 * WHO MAY LINK A SUPPLIER CREDIT NOTE TO CLOSED UNITS. Every role that can create purchase orders can also invoice them today, so the two
 * permissions cannot be told apart through a role: the check is mocked and asked which one each action requires.
 */
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const asked: string[] = []
let denied = new Set<string>()
class Denied extends Error {}
const calls: string[] = []

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      asked.push(permission)
      if (denied.has(permission)) throw new Denied(`Forbidden: missing permission ${permission}`)
      return { user: { id: 'u', role: 'ADMIN' } }
    },
  },
})
mock.module('@/lib/auth/session-gates', { namedExports: { isAuthorizationDenial: (error: unknown) => error instanceof Denied } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })

test('linking or drafting, and closing with chosen notes, ask for the invoicing permission', async () => {
  const service = await import('@/lib/domain/purchasing/po-line-short-closing')
  mock.module('@/lib/domain/purchasing/po-line-short-closing', {
    namedExports: {
      ...service,
      linkOrDraftShortCredit: async () => { calls.push('link'); return { replayed: false, drafts: [], warnings: [] } },
      closePoLineShort: async () => { calls.push('close'); throw new service.PoShortClosingRefusal('stopped here') },
    },
  })
  const actions = await import('../app/actions/po-short-closing.ts')
  denied = new Set(['purchasing.invoice'])
  const link = await actions.linkOrDraftPoShortCredit({ requestId: 'r', poId: 'p', billId: 'b', pieceIds: ['x'], creditNoteId: null })
  assert.deepEqual(link, { success: false, error: 'Forbidden: missing permission purchasing.invoice' })
  const request = { requestId: 'r', poLineId: 'l', qty: 1, expectedMissing: 1, resolution: 'SUPPLIER_REFUND' as const, shown: { billedQty: 0, bills: [], drafts: [], writeOff: null, receivesOrder: false } }
  const linking = await actions.closePoShortUnits({ ...request, linkCreditNoteIds: ['n'] })
  assert.deepEqual(linking, { success: false, error: 'Forbidden: missing permission purchasing.invoice' })
  assert.deepEqual(calls, [], 'nothing reached the service')
  asked.length = 0
  await actions.closePoShortUnits({ ...request, linkCreditNoteIds: [] })
  assert.ok(!asked.includes('purchasing.invoice'), 'closing without a note needs only purchasing.create')
  assert.equal(asked[0], 'purchasing.create')
})
