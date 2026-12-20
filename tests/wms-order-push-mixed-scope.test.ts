import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addedSkuRecord,
  buildPushInput,
  sentLineSkusOf,
  runWmsOrderPushSweepCore,
  spanRefusalExclusions,
  SPAN_REFUSAL_RECHECK_MS,
  type WmsOrderPushPort,
  type WmsPushCandidate,
  type WmsPushRevalidateLink,
  type WmsPushUpdateLink,
} from '../lib/domain/wms/order-push-sweep.ts'
import type { MixedScope } from '../lib/domain/wms/mixed-scope.ts'
import type { RefusedActionInput } from '../lib/domain/refused-actions.ts'
import { WmsOrderUpdatePartialError } from '../lib/connectors/wms/courier-form.ts'
import type { WmsOrderPushInput, WmsOrderPushResult, WmsOrderUpdateResult } from '../lib/connectors/wms/types.ts'
import { recordingTaskPort } from './helpers/operator-task-port.ts'

const NOW = () => new Date('2026-11-18T10:00:00.000Z')
const BINDINGS = [{ warehouseId: 'wh-1', externalWarehouseId: '301' }]

function candidate(overrides: Partial<WmsPushCandidate> = {}): WmsPushCandidate {
  return {
    id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, currency: 'GBP', customerName: 'Jane Doe', customerEmail: 'jane@example.com', customerVatNumber: null,
    shippingAddress: { line1: '1 St', city: 'Leeds', postcode: 'LS1', country: 'GB' }, shippingService: 'Royal Mail',
    subtotalForeign: 30, shippingForeign: 5, taxForeign: 7, taxRatePercent: 20, pricesIncludeVat: false, discountAmount: 3, totalForeign: 39,
    shipFromWarehouseId: 'wh-1', pushAttempts: 0,
    lines: [
      { id: 'l1', sku: 'A', qty: 2, taxForeign: 4, totalForeign: 20, description: 'Widget' },
      { id: 'l2', sku: 'B', qty: 1, taxForeign: 2, totalForeign: 10, description: 'Gadget' },
    ],
    ...overrides,
  }
}

const MIXED: MixedScope = {
  mode: 'MIXED', shippingCarried: true, discountMinor: 200, shippingMinor: 500, vatMinor: 500, hash: 'h1',
  lines: [{ lineId: 'l1', sku: 'A', description: 'Widget', quantity: 1, unitPriceExVat: 10, unitPriceVat: 2 }],
}

// ---- golden payload: a single-warehouse order is byte-identical whatever the flag says ----------------------------------------------------------------
// `shippingVatDerived` (order tax 7 minus line tax 6) is carried on the input but never sent as it stands: Mintsoft sends it only behind mintsoft_send_shipping_vat, so the wire payload is unchanged.
const GOLDEN = '{"orderNumber":"SO-1","externalReference":"so-1","externalWarehouseId":"301","currency":"GBP","shippingAddress":{"firstName":"Jane","lastName":"Doe","company":"","address1":"1 St","address2":"","town":"Leeds","county":"","postCode":"LS1","country":"GB"},"email":"jane@example.com","phone":null,"vatNumber":null,"comments":null,"courierService":"Royal Mail","courierServiceAlternates":["Royal Mail"],"courierServiceLegacy":null,"totalVat":7,"shippingExVat":5,"shippingVat":0,"shippingVatDerived":1,"discountExVat":3,"discountVat":0,"lines":[{"sku":"A","quantity":2,"unitPriceExVat":10,"unitPriceVat":2,"description":"Widget"},{"sku":"B","quantity":1,"unitPriceExVat":10,"unitPriceVat":2,"description":"Gadget"}]}'

test('golden: the single-warehouse payload is byte-identical with no scope, a FULL scope, and the pinned snapshot', () => {
  const off = JSON.stringify(buildPushInput(candidate(), '301'))
  const on = JSON.stringify(buildPushInput(candidate(), '301', { mode: 'FULL' }))
  assert.equal(on, off)
  assert.equal(off, GOLDEN)
})

test('golden through the sweep: a flag-ON port that answers FULL pushes the same bytes as a port with no scope support', async () => {
  const sent: string[] = []
  const run = async (loadMixedScope?: WmsOrderPushPort['loadMixedScope']) => {
    const { port } = makePort({ createCandidates: [candidate()], loadMixedScope })
    await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { sent.push(JSON.stringify(input)); return okPush() } }), 'mintsoft', port, { now: NOW })
  }
  await run(undefined)
  await run(async () => ({ mode: 'FULL' }))
  await run(async () => null)
  assert.equal(sent.length, 3)
  assert.equal(sent[0], GOLDEN)
  assert.deepEqual(sent, [sent[0], sent[0], sent[0]])
})

test('golden: an amendment of a single-warehouse order is the same payload with the flag on and off', async () => {
  const sent: string[] = []
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  for (const loadMixedScope of [undefined, async () => ({ mode: 'FULL' as const })]) {
    const { port } = makePort({ updatable: [link], loadMixedScope })
    await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent.push(JSON.stringify(input)); return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  }
  assert.equal(sent.length, 2)
  assert.equal(sent[0], sent[1])
})

// ---- scoped create --------------------------------------------------------------------------------------------------------------------------------
test('create: a MIXED scope sends only the scoped lines and money, skips the whole-order total check, and records the scope sent', async () => {
  let sentInput: WmsOrderPushInput | null = null
  const { port, recorded, upserts } = makePort({ createCandidates: [candidate()], loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { sentInput = input; return okPush() } }), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.deepEqual(sentInput!.lines, [{ sku: 'A', quantity: 1, unitPriceExVat: 10, unitPriceVat: 2, description: 'Widget' }])
  assert.equal(sentInput!.shippingExVat, 5)
  assert.equal(sentInput!.discountExVat, 2)
  assert.equal(sentInput!.totalVat, 5)
  assert.equal(upserts[0].create.totalMismatchPence, null, 'a part of an order is not compared with the whole')
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].orderId, 'so-1')
  assert.equal(recorded[0].scope.mode, 'MIXED')
})

test('create: a HOLD / REFUSED / EMPTY scope sends nothing: the order is parked as a local build failure with the reason', async () => {
  for (const scope of [
    { mode: 'HOLD', reason: 'units unallocated', unallocated: [] },
    { mode: 'REFUSED', reason: 'kit split', code: 'SPLIT_KIT', lineIds: ['l1'] },
    { mode: 'EMPTY', reason: 'nothing for this warehouse' },
  ] as MixedScope[]) {
    let pushed = 0
    const { port, validationFailures } = makePort({ createCandidates: [candidate()], loadMixedScope: async () => scope })
    const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW })
    assert.equal(pushed, 0)
    assert.equal(r.created, 0)
    assert.equal(r.validationFailed, 1)
    assert.match(validationFailures[0].error, new RegExp((scope as { reason: string }).reason))
  }
})

test('create: a scope that cannot be READ falls back to development (the whole order), never blocks a single-warehouse order', async () => {
  let sent: WmsOrderPushInput | null = null
  const { port } = makePort({ createCandidates: [candidate()], loadMixedScope: async () => { throw new Error('circular kit') } })
  const original = console.error
  console.error = () => {}
  let r
  try { r = await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { sent = input; return okPush() } }), 'mintsoft', port, { now: NOW }) } finally { console.error = original }
  assert.equal(r.created, 1)
  assert.equal(r.failed, 1, 'reported, so the cron answers failed')
  assert.equal(JSON.stringify(sent), GOLDEN)
})

// ---- scoped amend ---------------------------------------------------------------------------------------------------------------------------------
const dirtyLink = (over: Partial<WmsPushUpdateLink> = {}): WmsPushUpdateLink => ({
  id: 'link-1', externalOrderId: 'wms-1', pushWarehouseId: 'wh-1', scopeMode: 'MIXED', scopeHash: 'h0', scopeDirtyAt: new Date('2026-11-18T09:00:00.000Z'), pushedAt: new Date('2026-11-18T09:30:00.000Z'),
  order: { ...candidate(), shipFromWarehouseId: 'wh-1', updatedAt: new Date('2026-11-18T08:00:00.000Z') }, ...over,
})

test('amend: an allocation change (dirty, new hash) amends the warehouse order with the new scope and records it', async () => {
  let sentInput: WmsOrderPushInput | null = null
  const { port, recorded, updates } = makePort({ updatable: [dirtyLink()], loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sentInput = input; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 1)
  assert.deepEqual(sentInput!.lines.map((l) => [l.sku, l.quantity]), [['A', 1]])
  assert.equal(recorded.length, 1)
  assert.equal(updates[0].data.pushWarehouseId, 'wh-1')
})

test('amend: dirty but the same part would be sent: nothing is sent, the check is recorded', async () => {
  let called = 0
  const { port, recorded, updates } = makePort({ updatable: [dirtyLink({ scopeHash: 'h1' })], loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
  assert.equal(r.updated, 0)
  assert.equal(recorded.length, 1)
  assert.equal(updates.length, 0)
})

test('amend: a scope change on an order past NEW is not applied; the link is frozen (HIGH refused action), not retried', async () => {
  const { port, freezes, refusals } = makePort({ updatable: [dirtyLink()], loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ updated: false, status: 'NOT_NEW' }) }), 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 0)
  assert.equal(freezes.length, 1, 'frozen through the fenced write (the dirty mark is cleared only when set before the read)')
  assert.equal(refusals.find((x) => x.gate === 'WMS_ORDER_NOT_NEW')?.severity, 'HIGH')
})

test('amend: any other refusal (NOT_FOUND) is NOT a freeze', async () => {
  const { port, freezes } = makePort({ updatable: [dirtyLink()], loadMixedScope: async () => MIXED })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ updated: false, status: 'NOT_FOUND' }) }), 'mintsoft', port, { now: NOW })
  assert.equal(freezes.length, 0)
})

test('amend: a HOLD scope changes nothing in the warehouse and leaves the order due', async () => {
  let called = 0
  const { port, recorded, updates } = makePort({ updatable: [dirtyLink()], loadMixedScope: async () => ({ mode: 'HOLD', reason: 'units unallocated', unallocated: [] }) })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
  assert.equal(recorded.length, 1)
  assert.equal(updates.length, 0, 'not due by an order change: nothing to send')
})

test('amend: a split kit is escalated HIGH for a person and nothing is sent', async () => {
  let called = 0
  const { port, refusals } = makePort({ updatable: [dirtyLink()], loadMixedScope: async () => ({ mode: 'REFUSED', code: 'SPLIT_KIT', lineIds: ['l1'], reason: 'kit split' }) })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
  assert.equal(refusals.length, 1)
  assert.equal(refusals[0].gate, 'WMS_SCOPE_UNSENDABLE')
  assert.equal(refusals[0].severity, 'HIGH')
})

test('amend: the warehouse order is amended in the warehouse the link was pushed for, not the current ship-from', async () => {
  let sentInput: WmsOrderPushInput | null = null
  const link = dirtyLink({ pushWarehouseId: 'wh-2', order: { ...candidate(), shipFromWarehouseId: 'wh-1', updatedAt: new Date('2026-11-18T08:00:00.000Z') } })
  const { port } = makePort({ updatable: [link], bindings: [...BINDINGS, { warehouseId: 'wh-2', externalWarehouseId: '302' }], loadMixedScope: async () => MIXED })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sentInput = input; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(sentInput!.externalWarehouseId, '302')
})

const dueLink = (over: Partial<WmsPushUpdateLink> = {}): WmsPushUpdateLink => dirtyLink({ order: { ...candidate(), shipFromWarehouseId: 'wh-1', updatedAt: new Date('2026-11-18T09:45:00.000Z') }, ...over })
const HOLD: MixedScope = { mode: 'HOLD', reason: 'units unallocated', unallocated: [] }

test('amend (HIGH 1): an unsendable scope gates only the LINE SET: an address/service change still amends, on the lines the warehouse already holds', async () => {
  for (const scope of [HOLD, { mode: 'REFUSED', code: 'SPLIT_KIT', lineIds: ['l1'], reason: 'kit split' } as MixedScope]) {
    let sentInput: WmsOrderPushInput | null = null
    const { port, recorded, updates, refusals } = makePort({ updatable: [dueLink()], loadMixedScope: async () => scope, loadRecordedMixedScope: async () => MIXED })
    const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sentInput = input; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
    assert.equal(r.updated, 1)
    assert.deepEqual(sentInput!.lines.map((l) => [l.sku, l.quantity]), [['A', 1]], 'the recorded part, not the whole order and not the new line set')
    assert.equal(sentInput!.shippingAddress.address1, '1 St')
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].scope.mode, scope.mode, 'the unsendable check is recorded; the recorded part is NOT re-recorded as sent')
    assert.equal(updates[0].data.pushWarehouseId, 'wh-1')
    assert.equal(refusals.find((x) => x.gate === 'WMS_SCOPE_UNSENDABLE')?.severity, scope.mode === 'HOLD' ? 'MEDIUM' : 'HIGH', 'a standing row is written for HOLD too')
  }
})

test('amend (kit): an unsendable scope (HOLD/REFUSED) still attaches/refuses kit lines: a bare kit SKU never reaches the connector, on a MIXED link and with the flag on', async () => {
  const kitOrder = (updatedAt: Date) => ({
    ...candidate(), shipFromWarehouseId: 'wh-1', updatedAt,
    lines: [
      { id: 'l1', sku: 'A', qty: 2, taxForeign: 4, totalForeign: 20, description: 'Kit', product: { type: 'KIT', sku: 'A' } },
      { id: 'l2', sku: 'B', qty: 1, taxForeign: 2, totalForeign: 10, description: 'Gadget' },
    ],
  })
  const original = console.error
  console.error = () => {}
  try {
    for (const scope of [HOLD, { mode: 'REFUSED', code: 'SPLIT_KIT', lineIds: ['l1'], reason: 'kit split' } as MixedScope]) {
      // (1) a MIXED link: rebuilt from the recorded part, whose line is the kit
      const mixed = makePort({ updatable: [dueLink({ order: kitOrder(new Date('2026-11-18T09:45:00.000Z')) })], loadMixedScope: async () => scope, loadRecordedMixedScope: async () => MIXED })
      let sent: WmsOrderPushInput | null = null
      await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent = input; return { updated: true, status: 'NEW' } } }), 'mintsoft', mixed.port, { now: NOW })
      assert.equal(sent, null, 'a kit with no linked product id and no readable recipe is refused before any write (a bare kit SKU is never sent)')
      assert.ok(mixed.refusals.some((r) => r.gate !== 'WMS_SCOPE_UNSENDABLE'), 'the refusal is operator-visible')
      // (2) the flag on, the link not MIXED: the whole order's lines are reconciled
      const flagged = makePort({ updatable: [dueLink({ scopeMode: null, order: kitOrder(new Date('2026-11-18T09:45:00.000Z')) })], loadMixedScope: async () => scope })
      sent = null
      await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent = input; return { updated: true, status: 'NEW' } } }), 'mintsoft', flagged.port, { now: NOW })
      assert.equal(sent, null)
      assert.ok(flagged.refusals.some((r) => r.gate !== 'WMS_SCOPE_UNSENDABLE'))
    }
  } finally { console.error = original }
})

test('amend: a connector refusal before any write is an operator row when a retry cannot change it, and a plain retry when transient (either way no courier marker is left)', async () => {
  const { WmsAmendmentNotSentError } = await import('../lib/connectors/wms/courier-form.ts')
  const original = console.error
  console.error = () => {}
  try {
    for (const visible of [true, false]) {
      const { port, refusals, updates } = makePort({ updatable: [dueLink()], loadMixedScope: async () => MIXED })
      const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { throw new WmsAmendmentNotSentError('Not amended: recipe', visible) } }), 'mintsoft', port, { now: NOW })
      assert.equal(r.failed, 1)
      assert.equal(refusals.some((x) => x.gate === 'WMS_AMEND_UNBUILDABLE'), visible)
      assert.ok(updates.some((u) => String(u.data.lastError).includes('Not amended')))
    }
  } finally { console.error = original }
})

test('amend: a standing connector-side row stays OPEN across a repeated refusal and a transient failure; only an applied, not-due or partially applied amendment closes it', async () => {
  const { WmsAmendmentNotSentError } = await import('../lib/connectors/wms/courier-form.ts')
  const original = console.error
  console.error = () => {}
  try {
    const refused = makePort({ updatable: [dueLink()], loadMixedScope: async () => MIXED })
    await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { throw new WmsAmendmentNotSentError('Not amended: recipe', true) } }), 'mintsoft', refused.port, { now: NOW })
    assert.ok(refused.refusals.some((x) => x.gate === 'WMS_AMEND_UNBUILDABLE'))
    assert.equal(refused.resolves.filter((x) => x.gate === 'WMS_AMEND_UNBUILDABLE').length, 0, 'the row must not be closed and re-opened')
    // A transient failure (not operator-visible, or any plain error) leaves the standing row exactly as it is: its age must not restart.
    for (const failure of [new WmsAmendmentNotSentError('Not amended: read failed', false), new Error('Mintsoft request failed with status 503')]) {
      const transient = makePort({ updatable: [dueLink()], loadMixedScope: async () => MIXED })
      await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { throw failure } }), 'mintsoft', transient.port, { now: NOW })
      assert.equal(transient.resolves.filter((x) => x.gate === 'WMS_AMEND_UNBUILDABLE').length, 0, 'a transient failure must not close the standing row')
    }
    // A definitive outcome closes it: the amendment is applied, or the connector answers that it is no longer due (updated:false).
    for (const answer of [{ updated: true, status: 'NEW' }, { updated: false, status: 'NOT_NEW' }] as const) {
      const answered = makePort({ updatable: [dueLink()], loadMixedScope: async () => MIXED })
      await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ ...answer }) }), 'mintsoft', answered.port, { now: NOW })
      assert.ok(answered.resolves.some((x) => x.action === 'WMS_ORDER_AMEND'), `an answer of ${answer.status} closes the standing row`)
    }
    // A partially applied amendment (the connector wrote) closes it.
    const { WmsOrderUpdatePartialError } = await import('../lib/connectors/wms/courier-form.ts')
    const partial = makePort({ updatable: [dueLink()], loadMixedScope: async () => MIXED })
    await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { throw new WmsOrderUpdatePartialError('items failed', {}, []) } }), 'mintsoft', partial.port, { now: NOW })
    assert.equal(partial.resolves.filter((x) => x.gate === 'WMS_AMEND_UNBUILDABLE').length, 1)
  } finally { console.error = original }
})

test('amend: a header-only answer that held the items back keeps the link DUE for the items (not stamped pushed), records the header revision, and keeps the standing row in place', async () => {
  const original = console.error
  console.error = () => {}
  try {
    const { port, refusals, updates, recorded, resolves } = makePort({ updatable: [dueLink()], loadMixedScope: async () => MIXED })
    const reason = 'Mintsoft product 322271 linked to kit K is not a bundle in Mintsoft (yet): create the bundle in Mintsoft or link the kit to its Mintsoft bundle.'
    const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ updated: true, status: 'NEW', itemsNotApplied: reason }) }), 'mintsoft', port, { now: NOW })
    assert.equal(r.updated, 1)
    assert.equal(r.failed, 0)
    const row = refusals.find((x) => x.gate === 'WMS_AMEND_UNBUILDABLE')
    assert.ok(row, 'the standing row is raised')
    assert.match(String(row!.detail), /not a bundle in Mintsoft/)
    assert.equal(recorded.length, 0, 'no line scope is recorded as sent')
    const link = updates.find((u) => 'headerAppliedDigest' in u.data)
    assert.ok(link)
    assert.equal('pushedAt' in link!.data, false, 'the link is not stamped pushed: the items stay due')
    assert.equal(link!.data.headerAppliedDigest, null, 'no digest from a connector that reports none')
    assert.equal(link!.data.lastError, `Items held back in the warehouse: ${reason}`, 'the held items are visible on the link even if the row write failed')
    assert.equal('sentLineSkus' in link!.data, false)
    const blanket = resolves.find((x) => x.action === 'WMS_ORDER_AMEND' && !x.gate)
    assert.equal(blanket?.exceptGate, 'WMS_AMEND_UNBUILDABLE', 'the standing row is not closed and re-opened (its age is kept)')
  } finally { console.error = original }
})

/** A connector double that models the digest contract: the header it builds is `header`; an identical one the link already holds is not posted again. */
function digestConnector(state: { header: string; held: boolean; posts: number; seenDigests: Array<string | undefined> }) {
  return connector({
    updateOrder: async (_id: string, input: WmsOrderPushInput): Promise<WmsOrderUpdateResult> => {
      state.seenDigests.push(input.skipHeaderIfDigest)
      const skip = input.headerOnly !== true && input.skipHeaderIfDigest === state.header
      if (!skip) state.posts += 1
      return { updated: true, status: 'NEW', headerDigest: state.header, headerPosted: !skip, ...(state.held ? { itemsNotApplied: 'not a bundle (yet)' } : { itemsReconciled: true }) }
    },
  })
}

test('amend: a later sweep with an IDENTICAL header sends the items only (no header re-post) while held; a CHANGED header (same order revision, e.g. a scope change) is posted once, then items-only again; applied items advance the link and clear the digest', async () => {
  const original = console.error
  console.error = () => {}
  try {
    const state = { header: 'H1', held: true, posts: 0, seenDigests: [] as Array<string | undefined> }
    const sweep = async (digest: string | null) => {
      const made = makePort({ updatable: [dueLink({ headerAppliedDigest: digest })], loadMixedScope: async () => MIXED })
      const r = await runWmsOrderPushSweepCore(digestConnector(state), 'mintsoft', made.port, { now: NOW })
      return { r, made }
    }
    // first pass: header posted, digest stored, link not stamped pushed
    const first = await sweep(null)
    assert.equal(state.posts, 1)
    assert.equal(first.r.updated, 1)
    const stored = first.made.updates.find((u) => 'headerAppliedDigest' in u.data)
    assert.equal(stored!.data.headerAppliedDigest, 'H1')
    assert.equal('pushedAt' in stored!.data, false)
    // same header, still held, twice: no post, nothing counted, link not stamped
    for (let i = 0; i < 2; i += 1) {
      const later = await sweep('H1')
      assert.equal(later.r.updated, 0)
      assert.equal(later.made.updates.some((u) => 'pushedAt' in u.data), false)
    }
    assert.equal(state.posts, 1, 'unchanged header: items-only, no header re-post')
    // the header changes with the revision unchanged (an allocation move re-apportions the totals): posted once, the new digest stored
    state.header = 'H2'
    const changed = await sweep('H1')
    assert.equal(state.posts, 2)
    assert.equal(changed.r.updated, 1)
    assert.equal(changed.made.updates.find((u) => 'headerAppliedDigest' in u.data)!.data.headerAppliedDigest, 'H2')
    const again = await sweep('H2')
    assert.equal(state.posts, 2)
    assert.equal(again.r.updated, 0)
    // the bundle now exists: the items apply (header still not re-posted), the link advances and the digest is cleared
    state.held = false
    const applied = await sweep('H2')
    assert.equal(state.posts, 2)
    const done = applied.made.updates.find((u) => 'pushedAt' in u.data)
    assert.ok(done)
    assert.equal(done!.data.headerAppliedDigest, null)
  } finally { console.error = original }
})

test('amend: scope HOLD/REFUSED + a kit not yet a bundle: the header goes once; the next sweeps are items-only (no header re-post) and the scope row is never closed by the held-items path', async () => {
  const original = console.error
  console.error = () => {}
  try {
    for (const scope of [HOLD, { mode: 'REFUSED', code: 'SPLIT_KIT', lineIds: ['l1'], reason: 'kit split' } as MixedScope]) {
      const state = { header: 'HX', held: true, posts: 0, seenDigests: [] as Array<string | undefined> }
      const first = makePort({ updatable: [dueLink()], loadMixedScope: async () => scope, loadRecordedMixedScope: async () => MIXED })
      await runWmsOrderPushSweepCore(digestConnector(state), 'mintsoft', first.port, { now: NOW })
      const marker = first.updates.find((u) => 'headerAppliedDigest' in u.data)
      assert.equal(marker!.data.headerAppliedDigest, 'HX')
      assert.equal('pushedAt' in marker!.data, false)
      assert.deepEqual(first.resolves.find((x) => x.action === 'WMS_ORDER_AMEND' && !x.gate)?.exceptGate, ['WMS_AMEND_UNBUILDABLE', 'WMS_SCOPE_UNSENDABLE'], 'neither the scope row nor the unbuildable row is closed')
      for (let sweep = 0; sweep < 2; sweep += 1) {
        const later = makePort({ updatable: [dueLink({ headerAppliedDigest: 'HX' })], loadMixedScope: async () => scope, loadRecordedMixedScope: async () => MIXED })
        const r = await runWmsOrderPushSweepCore(digestConnector(state), 'mintsoft', later.port, { now: NOW })
        assert.equal(r.updated, 0)
        assert.equal(later.updates.some((u) => 'pushedAt' in u.data), false)
      }
      assert.equal(state.posts, 1, 'the header is sent at most once')
    }
  } finally { console.error = original }
})

test('amend: an unsendable scope with no recorded part to rebuild from sends nothing (never the whole order)', async () => {
  let called = 0
  const { port } = makePort({ updatable: [dueLink()], loadMixedScope: async () => HOLD, loadRecordedMixedScope: async () => null })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
})

test('amend: an EMPTY scope sends no amendment, raises one standing HIGH row for a person, and is stamped so it leaves the head of the batch (no cancel call)', async () => {
  let called = 0
  let cancels = 0
  const { port, refusals, updates, recorded } = makePort({ updatable: [dueLink()], loadMixedScope: async () => ({ mode: 'EMPTY', reason: 'nothing for this warehouse' }) })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } }, cancelOrder: async () => { cancels += 1; return { cancelled: true, status: 'CANCELLED' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
  assert.equal(cancels, 0, 'IMS never cancels the warehouse order for an EMPTY scope')
  assert.equal(refusals.length, 1)
  assert.equal(refusals[0].severity, 'HIGH')
  assert.match(String(refusals[0].detail), /does not cancel the warehouse order/)
  assert.equal(recorded.length, 1)
  assert.ok(updates.some((u) => u.data.pushedAt), 'pushedAt is stamped: not re-selected at the head of every batch')
})

test('amend: a shipped order is examined for its scope only: EMPTY is raised, and an unsendable scope on it makes no header amendment', async () => {
  let called = 0
  const shipped = dueLink({ order: { ...candidate(), shipFromWarehouseId: 'wh-1', updatedAt: new Date('2026-11-18T09:45:00.000Z'), status: 'SHIPPED' } })
  const { port, refusals } = makePort({ updatable: [shipped], loadMixedScope: async () => ({ mode: 'EMPTY', reason: 'nothing for this warehouse' }) })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
  assert.equal(refusals[0].severity, 'HIGH')
  const hold = makePort({ updatable: [shipped], loadMixedScope: async () => HOLD, loadRecordedMixedScope: async () => MIXED })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', hold.port, { now: NOW })
  assert.equal(called, 0, 'the shipping itself bumped updatedAt: that is not an amendment')
})

test('amend: no recorded part to rebuild from stamps pushedAt (not re-selected every sweep) and sends nothing', async () => {
  let called = 0
  const { port, updates } = makePort({ updatable: [dueLink()], loadMixedScope: async () => HOLD, loadRecordedMixedScope: async () => null })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(called, 0)
  assert.ok(updates.some((u) => u.data.pushedAt))
})

test('amend: a scope read that throws falls back to development for a link that is not MIXED, and fails closed for a MIXED one', async () => {
  const throwing = async () => { throw new Error('circular kit') }
  const original = console.error
  console.error = () => {}
  try {
    const sent: string[] = []
    const plain: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
    const a = makePort({ updatable: [plain], loadMixedScope: throwing })
    const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent.push(JSON.stringify(input)); return { updated: true, status: 'NEW' } } }), 'mintsoft', a.port, { now: NOW })
    assert.equal(r.updated, 1)
    const b = makePort({ updatable: [plain] })
    await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent.push(JSON.stringify(input)); return { updated: true, status: 'NEW' } } }), 'mintsoft', b.port, { now: NOW })
    assert.equal(sent[0], sent[1], 'byte-identical to a sweep with no scope support')
    let called = 0
    const c = makePort({ updatable: [dueLink()], loadMixedScope: throwing })
    const r3 = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { called += 1; return { updated: true, status: 'NEW' } } }), 'mintsoft', c.port, { now: NOW })
    assert.equal(called, 0)
    assert.equal(r3.failed, 1)
  } finally { console.error = original }
})

test('a header-only amendment on a link that is NOT MIXED is exactly development\'s payload', async () => {
  const sent: string[] = []
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', scopeMode: 'FULL', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  for (const loadMixedScope of [undefined, async () => HOLD]) {
    const { port } = makePort({ updatable: [link], loadMixedScope })
    await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent.push(JSON.stringify(input)); return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  }
  assert.equal(sent.length, 2)
  assert.equal(sent[0], sent[1])
})

test('flag turned OFF with a MIXED link: the scope is still read for it (the whole order is never sent)', async () => {
  const asked: boolean[] = []
  const { port } = makePort({ updatable: [dueLink()], loadMixedScope: async (_o: string, _w: string, linkIsMixed?: boolean) => { asked.push(linkIsMixed === true); return linkIsMixed ? MIXED : null } })
  let sentInput: WmsOrderPushInput | null = null
  await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sentInput = input; return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.deepEqual(asked, [true])
  assert.deepEqual(sentInput!.lines.map((l) => l.sku), ['A'])
})

test('golden (flag ON): a single-warehouse link amends exactly as development does, including a ship-from change (not the old pushWarehouseId)', async () => {
  const bindings = [...BINDINGS, { warehouseId: 'wh-old', externalWarehouseId: '399' }]
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', pushWarehouseId: 'wh-old', scopeMode: 'FULL', order: { ...candidate(), shipFromWarehouseId: 'wh-1' } }
  const sent: string[] = []
  const stamps: unknown[] = []
  for (const loadMixedScope of [undefined, async () => ({ mode: 'FULL' as const })]) {
    const { port, updates } = makePort({ updatable: [link], bindings, loadMixedScope })
    await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { sent.push(JSON.stringify(input)); return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
    stamps.push(updates[0].data.pushWarehouseId)
  }
  assert.equal(sent[0], sent[1])
  assert.match(sent[0], /"externalWarehouseId":"301"/)
  assert.deepEqual(stamps, ['wh-1', 'wh-1'])
})

test('create: the scope is read AGAIN after the claim and the send uses that read', async () => {
  let reads = 0
  let sentInput: WmsOrderPushInput | null = null
  const second: MixedScope = { ...(MIXED as Extract<MixedScope, { mode: 'MIXED' }>), lines: [{ lineId: 'l2', sku: 'B', description: 'Gadget', quantity: 1, unitPriceExVat: 10, unitPriceVat: 2 }] }
  const { port, recorded } = makePort({ createCandidates: [candidate()], loadMixedScope: async () => (++reads === 1 ? MIXED : second) })
  ;(port as { reloadOrderForPush?: unknown }).reloadOrderForPush = async () => ({})
  await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { sentInput = input; return okPush() } }), 'mintsoft', port, { now: NOW })
  assert.ok(reads >= 2)
  assert.deepEqual(sentInput!.lines.map((l) => l.sku), ['B'])
  assert.equal((recorded[0].scope as { lines: Array<{ sku: string }> }).lines[0].sku, 'B')
})

// ---- revalidation -----------------------------------------------------------------------------------------------------------------------------------
const parked = (): WmsPushRevalidateLink => ({ id: 'link-1', orderId: 'so-1', lastError: 'old', attempts: 0, dispatchedCallFloor: 0, pushedAt: null, externalOrderId: null, order: { ...candidate(), shipFromWarehouseId: 'wh-1' } })

test('revalidation: a parked order whose scope is still unsendable stays parked with the new reason (no re-queue, no remote call)', async () => {
  const { port, updates } = makePort({ revalidatable: { links: [parked()], total: 1 }, loadMixedScope: async () => ({ mode: 'HOLD', reason: 'units unallocated', unallocated: [] }) })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.revalidated, 0)
  assert.match(String(updates[0].data.lastError), /units unallocated/)
  assert.notEqual(updates[0].data.state, 'PENDING_CREATE')
})

test('revalidation: once the scope is sendable the order is re-queued for the create pass', async () => {
  const { port, updates } = makePort({ revalidatable: { links: [parked()], total: 1 }, loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.revalidated, 1)
  assert.equal(updates.some((u) => u.data.state === 'PENDING_CREATE'), true)
})

// ---- o3d-jtfy7: #1096 review follow-ups -------------------------------------------------------------------------------------------------------------
const REMAP = { p1: { sku: 'B', earlier: ['A'] } }
const remapCandidate = (over: Partial<WmsPushCandidate> = {}) => candidate({ skuRemap: REMAP, lines: [{ id: 'l1', sku: 'A', productId: 'p1', qty: 1, taxForeign: 0, totalForeign: 10, description: 'Widget' }], ...over })

test('o3d-jtfy7: a MIXED record is built from the lines of the scope that was sent (their SKU), not from the order lines re-read since', () => {
  // The line's SKU was edited between the scope read (A) and the order reload (A2): the wire carried A.
  const order = candidate({ lines: [{ id: 'l1', sku: 'A2', qty: 2, taxForeign: 4, totalForeign: 20, description: 'Widget' }, { id: 'l2', sku: 'B', qty: 1, taxForeign: 2, totalForeign: 10, description: 'Gadget' }] })
  assert.deepEqual(sentLineSkusOf(order as never, MIXED), { l1: { own: 'A', sent: 'A', qty: 1 } })
  assert.deepEqual(buildPushInput(order as never, '301', MIXED).lines.map((l) => l.sku), ['A'])
})

test('o3d-jtfy7: a failed create write that followed an accepted push records the SKUs that push sent (PENDING_VERIFY), not nothing', async () => {
  const { port, upserts } = makePort({ createCandidates: [remapCandidate()] })
  let calls = 0
  port.upsertByOrder = async (orderId, create, update) => { calls += 1; upserts.push({ orderId, create, update }); if (calls === 1) throw new Error('db down') }
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(upserts.length, 2)
  assert.equal(upserts[1].create.state, 'PENDING_VERIFY')
  assert.deepEqual(upserts[1].create.sentLineSkus, { l1: { own: 'A', sent: 'B', qty: 1 } })
  assert.deepEqual(upserts[1].update.sentLineSkus, { l1: { own: 'A', sent: 'B', qty: 1 } })
})

test('o3d-jtfy7: a partially applied amendment records the SKU of each line it had already added, so the retry does not re-derive it from the flag', async () => {
  const link: WmsPushUpdateLink = { id: 'link-1', externalOrderId: 'wms-1', order: { ...remapCandidate(), shipFromWarehouseId: 'wh-1' } }
  const { port, updates } = makePort({ updatable: [link] })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { throw new WmsOrderUpdatePartialError('items failed', {}, ['B']) } }), 'mintsoft', port, { now: NOW })
  assert.equal(r.failed, 1)
  const failure = updates.find((u) => typeof u.data.lastError === 'string' && /items failed/.test(u.data.lastError))
  assert.deepEqual(failure?.data.sentLineSkus, { l1: { own: 'A', sent: 'B' } })
})

test('o3d-jtfy7: the partial-amendment record keeps the entries already held, adds only absent lines whose SKU was added (without a quantity: the fallback fails closed), and is null when nothing was added', () => {
  const order = remapCandidate({ lines: [{ id: 'l1', sku: 'A', productId: 'p1', qty: 1, taxForeign: 0, totalForeign: 10, description: 'W' }, { id: 'l2', sku: 'C', productId: 'p2', qty: 1, taxForeign: 0, totalForeign: 10, description: 'X' }], sentSkuByLine: { l2: { own: 'C', sent: 'C' } } })
  assert.deepEqual(addedSkuRecord(order as never, undefined, [' B ']), { l1: { own: 'A', sent: 'B' }, l2: { own: 'C', sent: 'C' } })
  assert.equal(addedSkuRecord(order as never, undefined, []), null)
  assert.equal(addedSkuRecord(order as never, undefined, ['C']), null, 'a line the record already holds is not touched')
})

test('o3d-jtfy7: a MIXED link whose amendment failed part-way is stamped with the warehouse the header was SENT to (a mapped push warehouse), not the ship-from', async () => {
  const { port, updates } = makePort({ updatable: [dirtyLink({ pushWarehouseId: 'wh-2' })], bindings: [...BINDINGS, { warehouseId: 'wh-2', externalWarehouseId: '302' }], loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => { throw new WmsOrderUpdatePartialError('items failed', { courierFallback: true }) } }), 'mintsoft', port, { now: NOW })
  assert.equal(r.failed, 1)
  const failure = updates.find((u) => typeof u.data.lastError === 'string' && /items failed/.test(u.data.lastError))
  assert.equal(failure?.data.pushWarehouseId, 'wh-2')
})

// ---- harness ---------------------------------------------------------------------------------------------------------------------------------------
type Seed = {
  revalidatable?: { links: WmsPushRevalidateLink[]; total: number }
  bindings?: Array<{ warehouseId: string; externalWarehouseId: string }>
  createCandidates?: WmsPushCandidate[]
  updatable?: WmsPushUpdateLink[]
  loadMixedScope?: WmsOrderPushPort['loadMixedScope']
  loadRecordedMixedScope?: WmsOrderPushPort['loadRecordedMixedScope']
  orderSpansWarehouses?: WmsOrderPushPort['orderSpansWarehouses']
}
function makePort(seed: Seed) {
  const upserts: Array<{ orderId: string; create: Record<string, unknown>; update: Record<string, unknown> }> = []
  const updates: Array<{ id: string; data: Record<string, unknown> }> = []
  const validationFailures: Array<{ orderId: string; error: string }> = []
  const recorded: Array<{ orderId: string; scope: MixedScope; readAt: Date }> = []
  const refusals: RefusedActionInput[] = []
  const resolves: Array<{ orderId: string; action: string; gate?: string; exceptGate?: string }> = []
  const freezes: Array<{ orderId: string; readAt: Date }> = []
  const taskPort = recordingTaskPort()
  const port: WmsOrderPushPort = {
    activeBindings: async () => seed.bindings ?? BINDINGS,
    releasableHeldOrders: async () => [],
    createCandidates: async () => seed.createCandidates ?? [],
    revalidatableLinks: async () => seed.revalidatable ?? { links: [], total: 0 },
    recordValidationFailure: async (orderId, _connector, error) => { validationFailures.push({ orderId, error }); return true },
    claimForCreate: async () => 'CLAIMED',
    verifiableLinks: async () => [],
    updatableLinks: async () => seed.updatable ?? [],
    holdableLinks: async () => [],
    cancellableLinks: async () => [],
    upsertByOrder: async (orderId, create, update) => { upserts.push({ orderId, create, update }) },
    updateLink: async (id, data) => { updates.push({ id, data }) },
    updateLinkIfCreateClaimOwned: async () => true,
    updateLinkIfState: async (id, _from, data) => { updates.push({ id, data }); return true },
    raiseOperatorTask: taskPort.raiseOperatorTask,
    countOpenOperatorTasks: taskPort.countOpenOperatorTasks,
    recordEvent: async () => {},
    recordRefusedAction: async (input) => { refusals.push(input) },
    resolveRefusedActions: async (orderId: string, action: string, gate?: string, exceptGate?: string) => { resolves.push({ orderId, action, gate, exceptGate }) },
    freezeMixedScope: async (orderId: string, readAt: Date) => { freezes.push({ orderId, readAt }) },
    ...(seed.orderSpansWarehouses ? { orderSpansWarehouses: seed.orderSpansWarehouses } : {}),
    ...(seed.loadRecordedMixedScope ? { loadRecordedMixedScope: seed.loadRecordedMixedScope } : {}),
    ...(seed.loadMixedScope ? { loadMixedScope: seed.loadMixedScope, recordMixedScope: async (orderId: string, scope: MixedScope, readAt: Date) => { recorded.push({ orderId, scope, readAt }) } } : {}),
  }
  return { port, upserts, updates, validationFailures, recorded, refusals, resolves, freezes }
}
const okPush = async (): Promise<WmsOrderPushResult> => ({ externalOrderId: 'wms-1', externalOrderNumber: 'WN-1', status: 'NEW' })
function connector(overrides: { pushOrder?: (input: WmsOrderPushInput) => Promise<WmsOrderPushResult>; updateOrder?: (id: string, input: WmsOrderPushInput) => Promise<WmsOrderUpdateResult>; cancelOrder?: () => Promise<{ cancelled: boolean; status: string }> } = {}) {
  return {
    pushOrder: overrides.pushOrder ?? okPush,
    updateOrder: (overrides.updateOrder ?? (async () => ({ updated: true, status: 'NEW' }))) as never,
    cancelOrder: (overrides.cancelOrder ?? (async () => ({ cancelled: true, status: 'CANCELLED' }))) as never,
  }
}

test('create: a connector that resolves the input from its settings (shipping VAT) is audited and sent with the SAME figure, and the push total guard reads it too', async () => {
  const sent: WmsOrderPushInput[] = []
  const events: Array<{ after?: { intent?: { shippingVat?: number } } }> = []
  const { port } = makePort({ createCandidates: [candidate()] })
  port.recordEvent = (async (event: never) => { events.push(event) }) as never
  const resolving = { ...connector({ pushOrder: async (input) => { sent.push(input); return okPush() } }), resolvePushInput: async (input: WmsOrderPushInput) => ({ ...input, shippingVat: input.shippingVatDerived ?? 0 }) }
  await runWmsOrderPushSweepCore(resolving as never, 'mintsoft', port, { now: NOW })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.shippingVat, 1, 'the wire carries the derived figure')
  const created = events.find((event) => event.after?.intent)
  assert.equal(created?.after?.intent?.shippingVat, 1, 'the audit intent records what was sent, not 0')
})

test('create: a resolver that throws REFUSES the push for that order (nothing is sent, the claim is given back, it counts as failed): guard, audit and wire never diverge', async () => {
  const sent: WmsOrderPushInput[] = []
  const { port } = makePort({ createCandidates: [candidate()] })
  const resolving = { ...connector({ pushOrder: async (input) => { sent.push(input); return okPush() } }), resolvePushInput: async () => { throw new Error('settings unreadable') } }
  const r = await runWmsOrderPushSweepCore(resolving as never, 'mintsoft', port, { now: NOW })
  assert.equal(sent.length, 0, 'nothing reaches the wire when the input could not be resolved')
  assert.equal(r.failed, 1)
})

test('amend: a resolver that throws sends no amendment (the link fails and stays due)', async () => {
  const updated: WmsOrderPushInput[] = []
  const { port } = makePort({ updatable: [dirtyLink()], loadMixedScope: async () => MIXED })
  const resolving = { ...connector({ updateOrder: async (_id: string, input: WmsOrderPushInput) => { updated.push(input); return { updated: true, status: 'NEW' } } }), resolvePushInput: async () => { throw new Error('settings unreadable') } }
  const r = await runWmsOrderPushSweepCore(resolving as never, 'mintsoft', port, { now: NOW })
  assert.equal(updated.length, 0)
  assert.equal(r.updated, 0)
})

// ---- o3d-k6x6m ------------------------------------------------------------------------------------------------------------------------------------
test('o3d-k6x6m: a MIXED amendment is held against the warehouse it is actually sent to (an unmapped push warehouse falls back to ship-from)', async () => {
  const seen: Array<string | null | undefined> = []
  for (const bindings of [BINDINGS, [...BINDINGS, { warehouseId: 'wh-2', externalWarehouseId: '302' }]]) {
    const { port } = makePort({ updatable: [dirtyLink({ pushWarehouseId: 'wh-2' })], loadMixedScope: async () => MIXED, bindings })
    port.reloadOrderForPush = async (_id: string, sentTo?: string | null) => { seen.push(sentTo); return {} }
    await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  }
  assert.deepEqual(seen, ['wh-1', 'wh-2'], 'unmapped: ship-from (where it goes); mapped: the push warehouse')
})

test('o3d-k6x6m: a post-claim reload that no longer builds is a VALIDATION hold at the claim\'s own attempts, not PENDING_CREATE (which the next pass would convert to the ambiguous dispatched-call floor)', async () => {
  const writes: Array<Record<string, unknown>> = []
  let pushed = 0
  const { port } = makePort({ createCandidates: [candidate()] })
  port.reloadOrderForPush = async () => ({ ...candidate(), lines: [{ id: 'l1', sku: 'NEW', productId: 'p1', qty: 1, taxForeign: 0, totalForeign: 10, description: 'W' }], skuRenameHolds: [{ productId: 'p1', wmsValue: 'OLD' }] }) as never
  port.updateLinkIfCreateClaimOwned = async (_id, _stamp, data) => { writes.push(data as Record<string, unknown>); return true }
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW })
  assert.equal(pushed, 0)
  assert.equal(r.validationFailed, 1)
  assert.equal(writes.length, 1)
  assert.equal(writes[0]!.state, 'VALIDATION_FAILED')
  assert.equal(writes[0]!.attempts, 0)
  assert.match(String(writes[0]!.lastError), /Order held: SKU NEW was renamed/)
})

test('o3d-gzszk: the post-claim VALIDATION_FAILED park writes an audit event (like the candidate-build park)', async () => {
  const events: Array<Record<string, unknown>> = []
  const { port } = makePort({ createCandidates: [candidate()] })
  port.reloadOrderForPush = async () => ({ ...candidate(), lines: [{ id: 'l1', sku: 'NEW', productId: 'p1', qty: 1, taxForeign: 0, totalForeign: 10, description: 'W' }], skuRenameHolds: [{ productId: 'p1', wmsValue: 'OLD' }] }) as never
  port.recordEvent = async (event) => { events.push(event as unknown as Record<string, unknown>) }
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.validationFailed, 1)
  const audited = events.filter((e) => e.action === 'order_validate')
  assert.equal(audited.length, 1)
  assert.equal(audited[0]!.outcome, 'FAILED')
  assert.equal(audited[0]!.entityId, 'so-1')
  assert.match(String(audited[0]!.error), /Order held: SKU NEW was renamed/)
})

test('o3d-gzszk: a MIXED amendment whose push warehouse is UNMAPPED stamps the warehouse it was actually sent to (the ship-from), not the stale push warehouse', async () => {
  const { port, updates } = makePort({ updatable: [dirtyLink({ pushWarehouseId: 'wh-2' })], loadMixedScope: async () => MIXED })
  const r = await runWmsOrderPushSweepCore(connector({ updateOrder: async () => ({ updated: true, status: 'NEW' }) }), 'mintsoft', port, { now: NOW })
  assert.equal(r.updated, 1)
  assert.equal(updates[0].data.pushWarehouseId, 'wh-1')
})

// ---- fail-closed create while the mixed-warehouse push is OFF (no scope: the whole order would go) ----------------------------------------------------
const SPANNING_GATE = { action: 'WMS_ORDER_CREATE', gate: 'WMS_ORDER_SPANS_WAREHOUSES' }

test('create, flag OFF: a mixed order is NOT pushed, no link is written, no attempt is spent, and one standing HIGH row is raised per sweep (deduplicated by its key)', async () => {
  let pushed = 0
  let claims = 0
  const asked: Array<[string, string]> = []
  const { port, upserts, updates, refusals, validationFailures } = makePort({ createCandidates: [candidate()], orderSpansWarehouses: async (orderId, warehouseId) => { asked.push([orderId, warehouseId]); return true } })
  port.claimForCreate = async () => { claims += 1; return 'CLAIMED' }
  const warn = console.warn
  console.warn = () => {}
  let r
  try { r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW }) } finally { console.warn = warn }
  assert.deepEqual(asked, [['so-1', 'wh-1']])
  assert.equal(pushed, 0)
  assert.equal(claims, 0, 'never claimed: no link, no attempt')
  assert.equal(upserts.length + updates.length + validationFailures.length, 0)
  assert.equal(r.created, 0)
  assert.equal(r.failed, 0, 'a refusal for an operator is not a failure')
  assert.equal(refusals.length, 1)
  assert.equal(refusals[0]!.entityId, 'so-1')
  assert.equal(refusals[0]!.action, SPANNING_GATE.action)
  assert.equal(refusals[0]!.gate, SPANNING_GATE.gate)
  assert.equal(refusals[0]!.severity, 'HIGH')
  assert.match(String(refusals[0]!.detail), /more than one warehouse/)
  assert.match(String(refusals[0]!.detail), /Split or reallocate/)
  // The same key on the next sweep: the real recorder upserts on (entity, action, gate), so it stays ONE row; the order is offered again.
  await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(new Set(refusals.map((row) => `${row.entityId}|${row.action}|${row.gate}`)).size, 1)
})

test('create, flag OFF: once the order is no longer mixed it is pushed exactly as before (payload byte-identical) and the standing row is closed', async () => {
  let spans = true
  let sent: WmsOrderPushInput | null = null
  const { port, resolves, refusals } = makePort({ createCandidates: [candidate()], orderSpansWarehouses: async () => spans })
  const c = connector({ pushOrder: async (input) => { sent = input; return okPush() } })
  const warn = console.warn
  console.warn = () => {}
  try { await runWmsOrderPushSweepCore(c, 'mintsoft', port, { now: NOW }) } finally { console.warn = warn }
  assert.equal(sent, null)
  assert.equal(refusals.length, 1)
  spans = false
  const r = await runWmsOrderPushSweepCore(c, 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 1)
  assert.equal(JSON.stringify(sent), GOLDEN)
  assert.ok(resolves.some((row) => row.orderId === 'so-1' && row.action === SPANNING_GATE.action && row.gate === SPANNING_GATE.gate), 'the standing row is closed once the order is sent')
  assert.equal(refusals.length, 1, 'nothing further is raised')
})

test('create, flag OFF: a single-warehouse order pushes with a payload identical to a port that has no guard at all', async () => {
  const bodies: string[] = []
  for (const orderSpansWarehouses of [undefined, async () => false]) {
    const { port, refusals } = makePort({ createCandidates: [candidate()], ...(orderSpansWarehouses ? { orderSpansWarehouses } : {}) })
    await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { bodies.push(JSON.stringify(input)); return okPush() } }), 'mintsoft', port, { now: NOW })
    assert.equal(refusals.length, 0)
  }
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])
  assert.equal(bodies[0], GOLDEN)
})

test('create, flag OFF: a read of the order that FAILS fails closed (nothing is pushed or claimed, no row) and counts as failed', async () => {
  let pushed = 0
  let claims = 0
  const { port, refusals, upserts } = makePort({ createCandidates: [candidate()], orderSpansWarehouses: async () => { throw new Error('connection reset') } })
  port.claimForCreate = async () => { claims += 1; return 'CLAIMED' }
  const original = console.error
  console.error = () => {}
  let r
  try { r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW }) } finally { console.error = original }
  assert.equal(pushed, 0)
  assert.equal(claims, 0)
  assert.equal(r.failed, 1)
  assert.equal(r.created, 0)
  assert.equal(refusals.length + upserts.length, 0)
})

test('create, flag OFF: an exception that cannot be written still does not push, and counts as failed', async () => {
  let pushed = 0
  const { port } = makePort({ createCandidates: [candidate()], orderSpansWarehouses: async () => true })
  port.recordRefusedAction = async () => { throw new Error('db down') }
  const warn = console.warn
  const original = console.error
  console.warn = () => {}
  console.error = () => {}
  let r
  try { r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW }) } finally { console.warn = warn; console.error = original }
  assert.equal(pushed, 0)
  assert.equal(r.failed, 1)
})

test('create, flag ON: the guard is never consulted and a MIXED order is sent as its part exactly as before', async () => {
  let asked = 0
  let sent: WmsOrderPushInput | null = null
  // A real port answers false while the flag is on; a spy that would answer true proves the sweep does not ask when a scope was read.
  const { port, refusals } = makePort({ createCandidates: [candidate()], loadMixedScope: async () => MIXED, orderSpansWarehouses: async () => { asked += 1; return true } })
  const r = await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { sent = input; return okPush() } }), 'mintsoft', port, { now: NOW })
  assert.equal(asked, 0)
  assert.equal(r.created, 1)
  assert.equal(refusals.length, 0)
  assert.equal(sent!.lines.length, 1)
})

test('create, flag ON: a scope that cannot be read still falls back to the whole order, and the guard is not asked (unchanged)', async () => {
  let asked = 0
  let sent: WmsOrderPushInput | null = null
  const { port } = makePort({ createCandidates: [candidate()], loadMixedScope: async () => { throw new Error('circular kit') }, orderSpansWarehouses: async () => { asked += 1; return true } })
  const original = console.error
  console.error = () => {}
  try { await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { sent = input; return okPush() } }), 'mintsoft', port, { now: NOW }) } finally { console.error = original }
  assert.equal(asked, 0)
  assert.equal(JSON.stringify(sent), GOLDEN)
})

test('create, flag OFF: an order that became mixed between the first read and the claim is not sent: the claim is given back with no attempt spent', async () => {
  let calls = 0
  let pushed = 0
  const givenBack: Array<Record<string, unknown>> = []
  const { port, refusals } = makePort({ createCandidates: [candidate()], orderSpansWarehouses: async () => { calls += 1; return calls > 1 } })
  ;(port as { reloadOrderForPush?: unknown }).reloadOrderForPush = async () => ({})
  port.updateLinkIfCreateClaimOwned = async (_orderId: string, _at: Date, data: Record<string, unknown>) => { givenBack.push(data); return true }
  const warn = console.warn
  console.warn = () => {}
  let r
  try { r = await runWmsOrderPushSweepCore(connector({ pushOrder: async () => { pushed += 1; return okPush() } }), 'mintsoft', port, { now: NOW }) } finally { console.warn = warn }
  assert.equal(calls, 2)
  assert.equal(pushed, 0)
  assert.equal(r.created, 0)
  assert.equal(givenBack.length, 1)
  assert.equal(givenBack[0]!.state, 'PENDING_CREATE')
  assert.equal(givenBack[0]!.attempts, 0)
  assert.equal(givenBack[0]!.lastAttemptAt, null)
  assert.equal(refusals.length, 1)
})

test('amend, flag OFF: a link already pushed whole (not MIXED) is amended exactly as before: the create guard is not asked', async () => {
  let asked = 0
  const sent: WmsOrderPushInput[] = []
  const { port } = makePort({ updatable: [dueLink({ scopeMode: null as never, scopeHash: null as never, scopeDirtyAt: null as never })], orderSpansWarehouses: async () => { asked += 1; return true } })
  await runWmsOrderPushSweepCore(connector({ updateOrder: async (_id, input) => { sent.push(input); return { updated: true, status: 'NEW' } } }), 'mintsoft', port, { now: NOW })
  assert.equal(asked, 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.lines.length, 2, 'the whole order, as the link was pushed')
})

test('create, flag OFF: refused mixed orders rotate out of the queue, so N mixed orders at the head do not starve a single-warehouse order behind them', async () => {
  const BATCH = 3
  const mixedIds = ['m1', 'm2', 'm3', 'm4']
  const all = [...mixedIds.map((id) => candidate({ id, orderNumber: id })), candidate({ id: 'ok', orderNumber: 'OK' })]
  const pushedIds: string[] = []
  const t0 = new Date('2026-11-18T10:00:00.000Z').getTime()
  let clock = t0
  const { port, refusals } = makePort({ createCandidates: [], orderSpansWarehouses: async (orderId) => mixedIds.includes(orderId) })
  // The real port composes its query from the standing refusals through spanRefusalExclusions; the double does the same over the rows the sweep recorded.
  port.createCandidates = async (_c: string, _w: string[], limit: number) => {
    const open = [...new Map(refusals.map((row) => [row.entityId, { entityId: row.entityId, lastSeenAt: new Date(clock) }])).values()]
    const out = new Set(spanRefusalExclusions(open, new Map(), new Date(clock)))
    return all.filter((row) => !out.has(row.id) && !pushedIds.includes(row.id)).slice(0, limit)
  }
  const warn = console.warn
  console.warn = () => {}
  try {
    for (let sweep = 0; sweep < 3 && !pushedIds.includes('ok'); sweep += 1) {
      await runWmsOrderPushSweepCore(connector({ pushOrder: async (input) => { pushedIds.push(input.externalReference); return okPush() } }), 'mintsoft', port, { now: () => new Date(clock), batchSize: BATCH })
      clock += 60_000
    }
  } finally { console.warn = warn }
  assert.deepEqual(pushedIds, ['ok'], 'the single-warehouse order is created within two sweeps while 4 mixed orders (more than a batch) stand refused')
})

test('spanRefusalExclusions: leaves a refused order out for the recheck window, and lets it back at once when an allocation was written since', () => {
  const seen = new Date('2026-11-18T10:00:00.000Z')
  const open = [{ entityId: 'a', lastSeenAt: seen }, { entityId: 'b', lastSeenAt: seen }]
  const later = new Date(seen.getTime() + 60_000)
  assert.deepEqual(spanRefusalExclusions(open, new Map(), later), ['a', 'b'])
  assert.deepEqual(spanRefusalExclusions(open, new Map([['b', later]]), later), ['a'], 'a newer allocation write re-offers the order')
  assert.deepEqual(spanRefusalExclusions(open, new Map([['b', seen]]), later), ['a', 'b'], 'a write at or before the refusal does not')
  assert.deepEqual(spanRefusalExclusions(open, new Map(), new Date(seen.getTime() + SPAN_REFUSAL_RECHECK_MS)), [], 'read again after the window')
})

test('create, flag OFF: the standing row is closed as soon as the create is recorded, even when a raced withdrawal then pulls the order back', async () => {
  const { port, resolves } = makePort({ createCandidates: [candidate()], orderSpansWarehouses: async () => false })
  port.readWithdrawalState = async () => ({ withdrawalHoldAt: new Date('2026-11-18T09:59:00.000Z'), withdrawalApprovedAt: null })
  const r = await runWmsOrderPushSweepCore(connector(), 'mintsoft', port, { now: NOW })
  assert.equal(r.created, 0, 'precondition: the raced-withdrawal path was taken (not counted as created)')
  assert.ok(resolves.some((row) => row.orderId === 'so-1' && row.action === SPANNING_GATE.action && row.gate === SPANNING_GATE.gate))
})
