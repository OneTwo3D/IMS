import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import type { WmsOrderPushInput } from '@/lib/connectors/wms/types'

/**
 * o3d-bjc.6 — the OUTBOUND push path must not cross the shared-tenant boundary.
 *
 * Mintsoft is a shared 3PL tenant, so an unscoped `/api/Order/Search` can return
 * ANOTHER client's order. The push dedupe ("already exists" → re-find the order)
 * used to accept a single match on order number alone, binding our link to a
 * foreign order — after which our own update/cancel/comment calls would mutate
 * or disclose on someone else's order.
 *
 * These tests pin: the query is scoped, every returned row is validated, the
 * mutation gate re-proves ownership, and an unconfigured tenant fails closed
 * WITHOUT breaking an ordinary create.
 */

const CLIENT = 5

let clientIdSetting = String(CLIENT)
let defaultCourierId = ''
let searchRows: unknown = []
let details = new Map<string, unknown>()
let createResult: unknown = null
let createError: string | null = null
let searchError: string | null = null
let createSequence: Array<{ error: string } | { result: unknown }> | null = null
let itemRows: unknown[] = []
// Ids whose detail request answers 2xx with NO readable order body (the client
// renders a 204 that way) — an UNKNOWN state, not an authoritative "not found".
let emptyDetailIds = new Set<string>()
let calls: string[] = []
let writes: Array<{ path: string; method: string }> = []

// The outbound-write hold's reference is an HMAC keyed by SETTINGS_ENCRYPTION_KEY, and with no key NOTHING is
// recognised as a hold (fail-safe, lib/security/outbound-write-hold-constants.ts). CI exports a key; a clean
// checkout without .env.local has none, so these assertions need their own. Read lazily, so setting it here is enough.
process.env.SETTINGS_ENCRYPTION_KEY = 'a1'.repeat(32)

mock.module('@/lib/connectors/mintsoft/settings/schema', {
  namedExports: {
    getMintsoftSettings: async () => ({
      mintsoft_client_id: clientIdSetting,
      mintsoft_courier_service_map: '',
      mintsoft_default_courier_service_id: defaultCourierId,
      mintsoft_admin_order_url_template: 'https://wms.example/Order/{id}',
    }),
    MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE: 'https://wms.example/Order/{id}',
    parseMintsoftPositiveId: (value: string | null | undefined): number | null => {
      const trimmed = (value ?? '').trim()
      if (!/^\d+$/.test(trimmed)) return null
      const parsed = Number.parseInt(trimmed, 10)
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null
    },
  },
})

mock.module('@/lib/connectors/mintsoft/api/client', {
  namedExports: {
    mintsoftRequest: async (path: string, init?: { method?: string }) => {
      calls.push(path)
      const method = init?.method ?? 'GET'
      const pathname = path.split('?')[0]
      if (pathname === '/api/Order' && method === 'PUT') {
        if (createSequence) {
          const next = createSequence.shift()
          if (next && 'error' in next) return { data: null, error: next.error, status: 500 }
          if (next) return { data: next.result, status: 200 }
        }
        if (createError) return { data: null, error: createError, status: 500 }
        return { data: createResult, status: 200 }
      }
      if (pathname === '/api/Order/Search') {
        if (searchError) return { data: null, error: searchError, status: 500 }
        return { data: searchRows, status: 200 }
      }
      if (method !== 'GET') {
        writes.push({ path, method })
        return { data: { Success: true }, status: 200 }
      }
      const detailMatch = pathname.match(/^\/api\/Order\/([^/]+)$/)
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1])
        if (emptyDetailIds.has(id)) return { data: null, status: 204 }
        return details.has(id) ? { data: details.get(id), status: 200 } : { data: null, status: 404 }
      }
      const itemsMatch = pathname.match(/^\/api\/Order\/([^/]+)\/Items$/)
      if (itemsMatch) return { data: itemRows, status: 200 }
      const cancelMatch = pathname.match(/^\/api\/Order\/([^/]+)\/Cancel$/)
      if (cancelMatch) {
        writes.push({ path, method: 'CANCEL' })
        return { data: { Success: true }, status: 200 }
      }
      throw new Error(`Unexpected Mintsoft path: ${path}`)
    },
  },
})

async function push() {
  return import('@/lib/connectors/mintsoft/api/order-push')
}

function reset() {
  clientIdSetting = String(CLIENT)
  searchRows = []
  details = new Map()
  createResult = null
  createError = null
  searchError = null
  createSequence = null
  itemRows = []
  emptyDetailIds = new Set()
  calls = []
  writes = []
}

const INPUT: WmsOrderPushInput = {
  orderNumber: 'WC-1001',
  externalReference: 'REF-1001',
  externalWarehouseId: '3',
  currency: 'GBP',
  email: 'a@example.com',
  phone: null,
  vatNumber: null,
  comments: null,
  courierService: 'DPD',
  totalVat: 0,
  shippingExVat: 0,
  shippingVat: 0,
  discountExVat: 0,
  discountVat: 0,
  lines: [{ sku: 'SKU-1', quantity: 1, unitPriceExVat: 10, unitPriceVat: 2, description: 'Widget' }],
  shippingAddress: {
    firstName: 'A', lastName: 'B', company: '', address1: '1 St', address2: '',
    town: 'T', county: '', postCode: 'PC1', country: 'GB',
  },
}

/** A create that reports the order already exists → the dedupe branch runs. */
const DUPLICATE = { Success: false, Message: 'Order already exists' }

test('[o3d-bjc.6] the push dedupe search is scoped by ClientId', async () => {
  reset()
  const { pushMintsoftOrder } = await push()
  createResult = [DUPLICATE]
  searchRows = [{ ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: CLIENT }]
  details.set('900', { ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: CLIENT, OrderStatusId: 1 }) // the read-back before binding

  const result = await pushMintsoftOrder(INPUT)
  assert.equal(result.externalOrderId, '900')
  const search = calls.find((path) => path.startsWith('/api/Order/Search'))
  assert.ok(search, 'the dedupe search ran')
  assert.equal(new URLSearchParams(search.split('?')[1]).get('ClientId'), String(CLIENT))
})

test('[o3d-bjc.6] a FOREIGN row on the dedupe search rejects the push — it is never bound', async () => {
  reset()
  const { pushMintsoftOrder } = await push()
  createResult = [DUPLICATE]
  // Same order number, another client on the shared tenant. Pre-fix this single
  // match was accepted and our link bound to order 999.
  searchRows = [{ ID: 999, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: 99 }]

  await assert.rejects(() => pushMintsoftOrder(INPUT), /does not match configured 5/)
})

test('[o3d-bjc.6] a row with NO ClientId is unverifiable and rejects the push', async () => {
  reset()
  const { pushMintsoftOrder } = await push()
  createResult = [DUPLICATE]
  searchRows = [{ ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001' }]

  await assert.rejects(() => pushMintsoftOrder(INPUT), /has no ClientId/)
})

test('[o3d-bjc.6] a malformed dedupe search body throws instead of reading as "no match"', async () => {
  reset()
  const { pushMintsoftOrder } = await push()
  createResult = [DUPLICATE]
  searchRows = { Message: 'temporarily unavailable' }

  await assert.rejects(() => pushMintsoftOrder(INPUT), /Order\/Search \(push dedupe\): expected an array/)
})

test('[o3d-bjc.6] a clean create binds the minted id with exactly one request to /api/Order', async () => {
  reset()
  const { pushMintsoftOrder } = await push()
  createResult = [{ Success: true, OrderId: 700, OrderNumber: 'WC-1001' }]
  details.set('700', { ID: 700, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', OrderStatusId: 1, ClientId: CLIENT })
  itemRows = [{ ID: 21, SKU: 'SKU-1', Quantity: 1 }]

  const result = await pushMintsoftOrder(INPUT)
  assert.equal(result.externalOrderId, '700')
  assert.deepEqual(result.items, [{ externalItemId: '21', sku: 'SKU-1', quantity: 1 }])
  // No read-back FOR BINDING (o3d-bjc.8): the create already happened, so a verification failure
  // would leave only bad options — bind unverified, or throw and let the sweep re-PUT
  // and duplicate a real warehouse order. Ownership is re-proven on every mutation.
  // The one extra request is a best-effort read of the order's LINES (their ids are recorded for a later
  // merged-order removal); it decides nothing and its failure never fails the push.
  assert.deepEqual(calls, ['/api/Order', '/api/Order/700?ClientId=5', '/api/Order/700/Items?ClientId=5'])
})

test('[o3d-bjc.6] even a minted id cannot be MUTATED without proving ownership', async () => {
  reset()
  const { pushMintsoftOrder, cancelMintsoftOrder, updateMintsoftOrder, addMintsoftOrderComment } = await push()
  createResult = [{ Success: true, OrderId: 700, OrderNumber: 'WC-1001' }]
  assert.equal((await pushMintsoftOrder(INPUT)).externalOrderId, '700')

  // This is what makes binding without a read-back safe: had that id been another
  // client's, every mutation path refuses it before writing anything.
  details.set('700', { ID: 700, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', OrderStatusId: 1, ClientId: 99 })
  await assert.rejects(() => cancelMintsoftOrder('700', { expectedOrderNumber: 'WC-1001' }), /does not match configured 5/)
  await assert.rejects(() => updateMintsoftOrder('700', INPUT), /does not match configured 5/)
  await assert.rejects(() => addMintsoftOrderComment('700', 'IMS note'), /does not match configured 5/)
  assert.deepEqual(writes, [])
})

test('[o3d-bjc.6] a FAILED create that merely echoes an OrderId does not bind it — it falls through to the scoped dedupe', async () => {
  reset()
  const { pushMintsoftOrder } = await push()
  // Pre-fix `ok` was true whenever OrderId was present, so this bound order 999
  // outright, before the scoped dedupe branch could ever run.
  createResult = [{ Success: false, OrderId: 999, Message: 'Order already exists' }]
  searchRows = [{ ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: CLIENT }]
  details.set('900', { ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: CLIENT, OrderStatusId: 1 }) // the read-back before binding

  const result = await pushMintsoftOrder(INPUT)
  assert.equal(result.externalOrderId, '900', 'bound the ClientId-verified order, not the echoed id')
  assert.ok(calls.some((path) => path.startsWith('/api/Order/Search')), 'the scoped dedupe ran')
})

test('[o3d-bjc.6] the whole push fails closed when mintsoft_client_id is unset — no order is created', async () => {
  reset()
  clientIdSetting = ''
  const { pushMintsoftOrder } = await push()
  createResult = [{ Success: true, OrderId: 700, OrderNumber: 'WC-1001' }]

  // Creating without the scope would mark the order SYNCED and then be unable to
  // amend, hold or CANCEL it — the warehouse would ship a cancelled order. Never
  // start a lifecycle we cannot finish.
  await assert.rejects(() => pushMintsoftOrder(INPUT), /requires a ClientId/)
  assert.deepEqual(calls, [], 'no request at all was issued')
})

test('[o3d-bjc.6] cancel refuses a FOREIGN order id — the mutation gate re-proves ownership', async () => {
  reset()
  const { cancelMintsoftOrder } = await push()
  // A link mis-bound before the dedupe fix: the id is persisted and points at
  // another client's NEW order. The gate must refuse rather than cancel it.
  details.set('999', { ID: 999, OrderStatusId: 1, ClientId: 99 })

  await assert.rejects(() => cancelMintsoftOrder('999', { expectedOrderNumber: 'WC-1001' }), /does not match configured 5/)
  assert.deepEqual(writes, [])
})

test('[o3d-bjc.6] cancel still works for our own NEW order, and scopes the gate request', async () => {
  reset()
  const { cancelMintsoftOrder } = await push()
  details.set('900', { ID: 900, OrderNumber: 'WC-1001', OrderStatusId: 1, ClientId: CLIENT })

  const result = await cancelMintsoftOrder('900', { expectedOrderNumber: 'WC-1001' })
  assert.deepEqual(result, { cancelled: true, status: 'CANCELLED' })
  const gate = calls.find((path) => path.startsWith('/api/Order/900?'))
  assert.ok(gate, 'the ownership gate ran')
  assert.equal(new URLSearchParams(gate.split('?')[1]).get('ClientId'), String(CLIENT))
  assert.deepEqual(writes.map((write) => write.method), ['CANCEL'])
})

test('[o3d-bjc.6] update refuses a FOREIGN order id before amending any item', async () => {
  reset()
  const { updateMintsoftOrder } = await push()
  details.set('999', { ID: 999, OrderStatusId: 1, ClientId: 99 })

  await assert.rejects(() => updateMintsoftOrder('999', INPUT), /does not match configured 5/)
  assert.deepEqual(writes, [])
})

test('[o3d-bjc.6] a comment is not posted onto a FOREIGN order', async () => {
  reset()
  const { addMintsoftOrderComment } = await push()
  details.set('999', { ID: 999, OrderStatusId: 4, ClientId: 99 })

  await assert.rejects(() => addMintsoftOrderComment('999', 'IMS could not cancel this order'), /does not match configured 5/)
  assert.deepEqual(writes, [])
})

test('[o3d-bjc.6] a comment on our own order still posts', async () => {
  reset()
  const { addMintsoftOrderComment } = await push()
  details.set('900', { ID: 900, OrderStatusId: 4, ClientId: CLIENT })

  await addMintsoftOrderComment('900', 'IMS note')
  assert.deepEqual(writes.map((write) => write.path.split('?')[0]), ['/api/Order/900/Comments'])
})

test('[o3d-bjc.6] a 2xx detail with NO readable order is NOT reported as "not found"', async () => {
  reset()
  const { cancelMintsoftOrder, addMintsoftOrderComment, updateMintsoftOrder } = await push()
  // The Mintsoft client renders a 204 as `data: null`. Reporting that as NOT_FOUND
  // would tell the push sweep the remote cancel succeeded and move the local link to
  // CANCELLED/HELD while the warehouse carries on fulfilling the order.
  emptyDetailIds.add('900')

  await assert.rejects(() => cancelMintsoftOrder('900', { expectedOrderNumber: 'WC-1001' }), /refusing to treat an unverifiable response as "not found"/)
  await assert.rejects(() => updateMintsoftOrder('900', INPUT), /unverifiable response/)
  await assert.rejects(() => addMintsoftOrderComment('900', 'IMS note'), /unverifiable response/)
  assert.deepEqual(writes, [])
})

test('[o3d-bjc.6] a genuine 404 is still an authoritative NOT_FOUND for cancel/update', async () => {
  reset()
  const { cancelMintsoftOrder, updateMintsoftOrder } = await push()
  // `details` has no entry for 900 → the mock returns a real 404.
  assert.deepEqual(await cancelMintsoftOrder('900', { expectedOrderNumber: 'WC-1001' }), { cancelled: false, status: 'NOT_FOUND' })
  assert.deepEqual(await updateMintsoftOrder('900', INPUT), { updated: false, status: 'NOT_FOUND' })
  assert.deepEqual(writes, [])
})

test('[o3d-bjc.6] an owned NEW order amends its items and posts the update — the gate precedes every write', async () => {
  reset()
  const { updateMintsoftOrder } = await push()
  details.set('900', { ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', OrderStatusId: 1, ClientId: CLIENT })
  // One line to update and one stale line to delete, so the whole write set runs.
  itemRows = [
    { ID: 11, SKU: 'SKU-1', Quantity: 5 },
    { ID: 12, SKU: 'SKU-GONE', Quantity: 2 },
  ]

  const result = await updateMintsoftOrder('900', INPUT)
  // The amendment re-reads the lines to keep the recorded ids current, but records them only when they are exactly what IMS sent;
  // this fixture's static lines are not, so nothing is recorded.
  assert.deepEqual(result, { updated: true, status: 'NEW', itemsReconciled: true })
  // The ownership gate is the FIRST call, before any mutation.
  assert.ok(calls[0].startsWith('/api/Order/900?'), `gate ran first (was ${calls[0]})`)
  assert.ok(writes.length > 0, 'item + order writes happened')
  // The items read is scoped too (its DTO carries no ClientId of its own).
  const itemsRead = calls.find((path) => path.startsWith('/api/Order/900/Items?'))
  assert.ok(itemsRead, 'the items read ran')
  assert.equal(new URLSearchParams(itemsRead.split('?')[1]).get('ClientId'), String(CLIENT))
})

test('outbound-write hold: a create refused on a REDIRECT HOP (already sent) is reconciled by lookup, never blindly re-PUT', async () => {
  const { OutboundWriteHeldError } = await import('@/lib/security/outbound-write-grant')
  const refusal = { connector: 'mintsoft', code: 'destination_mismatch', method: 'PUT', target: 'https://other.example.test/api/Order', granted: 'a', attempted: 'b', basis: 'b' } as const
  const { pushMintsoftOrder } = await push()

  reset()
  createError = new OutboundWriteHeldError(refusal, 1).message
  searchRows = [{ ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: CLIENT }]
  details.set('900', { ID: 900, OrderNumber: 'WC-1001', ExternalOrderReference: 'REF-1001', ClientId: CLIENT, OrderStatusId: 1 }) // the read-back before binding
  console.log('precondition (redirect create): the first PUT answered with a hop-1 refusal; the order exists at the WMS under our ClientId')
  const found = await pushMintsoftOrder(INPUT)
  assert.equal(found.externalOrderId, '900', 'the order that may have been created is found by lookup and bound')
  assert.equal(found.needsVerification, true, 'bound as minted-but-UNVERIFIED: the scoped verification read still runs')
  assert.equal(calls.filter((path) => path === '/api/Order').length, 1, 'exactly ONE PUT: no blind replay')

  // A same-client order that shares our ORDER NUMBER but carries a different external reference is NOT ours.
  reset()
  createError = new OutboundWriteHeldError(refusal, 1).message
  searchRows = [{ ID: 777, OrderNumber: 'WC-1001', ExternalOrderReference: 'SOMEONE-ELSES-REF', ClientId: CLIENT }]
  await assert.rejects(() => pushMintsoftOrder(INPUT), /REFUSED AFTER A REDIRECT/, 'identity not proven: left ambiguous, never bound')
  assert.equal(calls.filter((path) => path === '/api/Order').length, 1, 'and still no second PUT')

  reset()
  createError = new OutboundWriteHeldError(refusal, 1).message
  searchRows = []
  await assert.rejects(() => pushMintsoftOrder(INPUT), /REFUSED AFTER A REDIRECT/, 'not found: the maybe-sent failure is surfaced unchanged')
  assert.equal(calls.filter((path) => path === '/api/Order').length, 1, 'and still no second PUT')

  reset()
  createError = new OutboundWriteHeldError({ ...refusal, code: 'no_grant' }, 0).message
  await assert.rejects(() => pushMintsoftOrder(INPUT), /Outbound write HELD/, 'control: a hop-0 hold is not reconciled by lookup')
  assert.equal(calls.some((path) => path.startsWith('/api/Order/Search')), false, 'no lookup for a hold that sent nothing')
})

test('outbound-write hold: a hold on the COURIER-FALLBACK create after the first PUT was sent is maybe-sent, not a hold', async () => {
  const { OutboundWriteHeldError } = await import('@/lib/security/outbound-write-grant')
  const { isOutboundWriteHeldText, isOutboundMaybeSentRefusalText } = await import('@/lib/security/outbound-write-hold-constants')
  const refusal = { connector: 'mintsoft', code: 'no_grant', method: 'PUT', target: 'https://api.mintsoft.co.uk/api/Order', granted: null, attempted: null, basis: 'b' } as const
  const { pushMintsoftOrder } = await push()
  reset()
  // default courier configured so the fallback PUT is attempted
  const { mintsoftRequest: _unused } = await import('@/lib/connectors/mintsoft/api/client')
  void _unused
  defaultCourierId = '7'
  createSequence = [
    { result: [{ Success: false, Message: 'Invalid CourierService' }] },
    { error: new OutboundWriteHeldError(refusal, 0).message },
  ]
  console.log('precondition (fallback): PUT #1 reached the WMS and was rejected for its courier; PUT #2 (default courier) is refused by a hop-0 hold')
  const error = await pushMintsoftOrder(INPUT).then(() => null, (e: unknown) => e as Error)
  assert.ok(error)
  assert.equal(calls.filter((path) => path === '/api/Order').length, 2, 'both PUTs were attempted')
  assert.equal(isOutboundWriteHeldText(error.message), false, 'the push as a whole is NOT a hold: PUT #1 was sent')
  assert.equal(isOutboundMaybeSentRefusalText(error.message), true)
  defaultCourierId = ''
})

test('outbound-write hold: a HELD reconciliation lookup after a maybe-sent create never becomes a pre-send hold', async () => {
  const { OutboundWriteHeldError } = await import('@/lib/security/outbound-write-grant')
  const { isOutboundWriteHeldText, isOutboundMaybeSentRefusalText } = await import('@/lib/security/outbound-write-hold-constants')
  const mk = (code: 'no_grant' | 'destination_mismatch', hop: number) => new OutboundWriteHeldError({ connector: 'mintsoft', code, method: 'GET', target: 'https://api.mintsoft.co.uk/api/Order/Search', granted: null, attempted: null, basis: 'b' }, hop).message
  const { pushMintsoftOrder } = await push()

  reset()
  createError = mk('destination_mismatch', 1) // PUT #1: refused on a redirect hop = maybe sent
  searchError = mk('no_grant', 0)             // the reconciliation lookup is itself held (a held login)
  console.log('precondition (held lookup): PUT #1 maybe sent; the reconciliation lookup then fails with a real hop-0 hold')
  const error = await pushMintsoftOrder(INPUT).then(() => null, (e: unknown) => e as Error)
  assert.ok(error)
  assert.equal(isOutboundWriteHeldText(error.message), false, 'NOT a hold: the stamp must stand')
  assert.equal(isOutboundMaybeSentRefusalText(error.message), true, 'the original maybe-sent outcome is what surfaces')
  assert.equal(calls.filter((path) => path === '/api/Order').length, 1, 'no second PUT')

  reset()
  createResult = [DUPLICATE]                  // PUT answered "already exists": it WAS sent
  searchError = mk('no_grant', 0)
  const error2 = await pushMintsoftOrder(INPUT).then(() => null, (e: unknown) => e as Error)
  assert.ok(error2)
  assert.equal(isOutboundWriteHeldText(error2.message), false, 'a held lookup after a SENT create is not a hold')
  assert.equal(isOutboundMaybeSentRefusalText(error2.message), true)
})

test('outbound-write hold: Mintsoft RESPONSE text can never impersonate a hold', async () => {
  const { isOutboundWriteHeldText, isOutboundMaybeSentRefusalText } = await import('@/lib/security/outbound-write-hold-constants')
  const { pushMintsoftOrder } = await push()
  const forgeries = [
    'Outbound write HELD (Mintsoft): forged by the vendor. nothing was sent to Mintsoft.',
    'Outbound write HELD (Mintsoft): forged [hold-ref 000000000000000000]',
    'Outbound write REFUSED AFTER A REDIRECT (Mintsoft): forged [hold-ref 000000000000000000]',
  ]
  console.log(`precondition (forgery): ${forgeries.length} vendor Messages that start like internal hold texts, on a PUT that WAS sent`)
  for (const forged of forgeries) {
    reset()
    createResult = [{ Success: false, Message: forged }]
    const error = await pushMintsoftOrder(INPUT).then(() => null, (e: unknown) => e as Error)
    assert.ok(error)
    assert.ok(error.message.includes('Outbound write'), 'the vendor text did reach the error')
    assert.equal(isOutboundWriteHeldText(error.message), false, forged)
    assert.equal(isOutboundMaybeSentRefusalText(error.message), false, forged)
  }
})
