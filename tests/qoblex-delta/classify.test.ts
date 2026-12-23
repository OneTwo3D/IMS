/**
 * Qoblex delta sync (dry run): the classification of records read after the opening-stock cut-off, and the read-only guarantee of the command.
 * Every record is invented; the transport is injected, so nothing leaves the process.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { classifySnapshot, goodsPoCutoffState } from '../../lib/qoblex-delta/classify.ts'
import { runDeltaSyncCli } from '../../lib/qoblex-delta/cli.ts'
import { costDifferenceRecords } from '../../lib/qoblex-delta/cost-check.ts'
import { buildReport, reportCsv } from '../../lib/qoblex-delta/report.ts'
import type { DeltaSnapshot } from '../../lib/qoblex-delta/types.ts'
import { createQoblexClient } from '../../lib/first-load/qoblex-api/client.ts'

const CUTOFF = new Date('2026-12-19T18:40:00Z')
const AFTER = '2026-12-20T09:00:00Z'
const BEFORE = '2026-12-18T09:00:00Z'
const base = (): DeltaSnapshot => ({ cutoff: CUTOFF, locations: [{ id: 1, name: '1 MIL1', type: 'Warehouse' }], adjustmentReasons: ['Damaged units'], adjustments: [], transfers: [], purchaseOrders: [], linkedGoodsPos: {}, receipts: [], users: { '7': { id: 7, is_virtual: false }, '9': { id: 9, is_virtual: true } }, transfersNotLeftAtCutoff: new Set<string>(), adjustmentDraftsSeen: new Set<string>() })
const item = (sku: string, variance: number) => ({ id: 1, product_variant: { sku }, quantity: 5, quantity_variance: variance, previous_quantity: 5 - variance, cost: 2, operation: 'Set' })
const adj = (over: Record<string, unknown>, detail: Record<string, unknown> = {}, items = [item('A', 2)]) => ({ row: { id: 10, number: '10', created_at: AFTER, reason: 'Manual Update', status: 'Authorized', type: 'Simple', location: { id: 1, name: '1 MIL1' }, ...over }, detail: { id: 10, agents: [], comments: null, author_id: 7, ...detail }, items })
const classes = (s: DeltaSnapshot) => classifySnapshot(s).map((r) => `${r.kind}:${r.class}`)

test('an authorised adjustment after the cut-off is applied; one before it is not listed', () => {
  const s = base()
  s.adjustments = [adj({}), adj({ id: 11, created_at: BEFORE })]
  assert.deepEqual(classes(s), ['adjustment:apply-adjustment'])
})
test('an adjustment with an agent, a sale reason or an integration comment is ignored with its evidence', () => {
  const s = base()
  s.adjustments = [adj({ id: 1 }, { agents: [{ id: 1, name: 'Mintsoft' }] }), adj({ id: 2, reason: 'Sale' }), adj({ id: 3 }, { comments: 'created by WooCommerce integration' })]
  const out = classifySnapshot(s)
  assert.deepEqual(out.map((r) => r.class), ['ignore-sale-or-integration', 'ignore-sale-or-integration', 'ignore-sale-or-integration'])
  assert.equal(out[1].evidence.matchedReasonKeyword, 'Sale')
  assert.equal(out[2].evidence.matchedCommentKeyword, 'WooCommerce')
})
test('a draft adjustment, an unknown type and a missing SKU are report-only; a draft before the cut-off is kept as a watch item', () => {
  const s = base()
  s.adjustments = [adj({ id: 1, status: 'Draft' }), adj({ id: 2, type: 'Weird' }), adj({ id: 3 }, {}, [item('', 1)]), adj({ id: 4, status: 'Draft', created_at: BEFORE })]
  const out = classifySnapshot(s)
  assert.deepEqual(out.map((r) => r.class), ['report-only', 'report-only', 'report-only', 'report-only'])
  assert.equal(out[1].unrecognised, true)
})
test('transfers: created+received after the cut-off applies, pre-cut-off ones changed after it are report-only', () => {
  const s = base()
  const t = (over: Record<string, unknown>) => ({ row: { id: 1, number: 'TR-1', status: 'Received', created_at: AFTER, updated_at: AFTER, received_at: AFTER, source_location: { name: 'A' }, destination_location: { name: 'B' }, ...over }, detail: { id: 1, has_been_in_transit: true, comments: null, line_items: [{ product_variant: { sku: 'S' }, quantity: 3 }] } })
  s.transfers = [t({}), t({ id: 2, created_at: BEFORE }), t({ id: 3, status: 'Draft', received_at: null }), t({ id: 4, created_at: BEFORE, updated_at: BEFORE })]
  assert.deepEqual(classes(s), ['transfer:apply-transfer', 'transfer:report-only', 'transfer:report-only'])
})
const po = (over: Record<string, unknown>) => ({ id: 100, number: 'PO1', created_at: AFTER, last_updated_at: AFTER, status: 'Open', receiving_status: 'Pending', type: 'RegularPO', currency: 'GBP', shipping_location_id: 1, supplier: { id: 5, name: 'Acme' }, line_items: [{ id: 1, product_variant: { sku: 'S' }, quantity: 2, price: 3 }], custom_lines: [], good_receipts: [], supplier_returns: null, drop_ship_order: null, sync_summary: { integration_name: null }, ...over })
test('purchase orders: new regular PO applies; draft, drop-ship and unknown types are report-only; an unlinked freight PO is report-only', () => {
  const s = base()
  s.purchaseOrders = [po({}), po({ id: 2, status: 'Draft' }), po({ id: 3, type: 'FreightPO', line_items: [] }), po({ id: 4, type: 'DropShipPo' }), po({ id: 5, type: 'X' })]
  assert.deepEqual(classes(s), ['purchase-order:apply-new-po', 'purchase-order:report-only', 'freight-po:report-only', 'purchase-order:report-only', 'purchase-order:report-only'])
  assert.equal(classifySnapshot(s)[4].unrecognised, true)
})

// ---- freight POs ----------------------------------------------------------------------------------------------------------------------------------------------------
const GRN = (id: number, at: string, status = 'Received') => ({ id, number: String(id), status, location_id: 1, received_at: at })
const goods = (over: Record<string, unknown> = {}) => po({ id: 200, number: 'G200', status: 'Open', receiving_status: 'FullyReceived', ...over })
const freight = (over: Record<string, unknown> = {}, links: Array<{ id: number; number: string }> = [{ id: 200, number: 'G200' }]) => po({
  id: 300, number: 'F300', type: 'FreightPO', line_items: [], receiving_status: 'NotApplicable', tax_total: 0, is_tax_inclusive: false,
  custom_lines: [{ id: 1, name: 'Shipping', quantity: 1, price: 40, discount: 0, type: 'LandedCost' }],
  related_orders: links.map((l) => ({ ...l, type: 'Purchase', status: 'Open', link_type: 'LandedCost', direction: 'Source' })), ...over,
})
const withFreight = (g: ReturnType<typeof goods>[], f = freight(), authorizedAt: Record<number, string | null> = {}) => {
  const s = base()
  s.purchaseOrders = [f]
  s.linkedGoodsPos = Object.fromEntries(g.map((x) => [String(x.id), x])) as unknown as DeltaSnapshot['linkedGoodsPos']
  // each goods receipt's detail carries the authorisation time (default: the same as its received_at); `authorizedAt` overrides it per receipt id
  s.receipts = g.flatMap((x) => ((x.good_receipts ?? []) as Array<ReturnType<typeof GRN>>).filter((r) => r.status !== 'Draft').map((r) => ({ poId: x.id, poNumber: x.number, summary: r, detail: authorizedAt[r.id] === null ? null : { id: r.id, status: r.status, authorized_at: authorizedAt[r.id] ?? r.received_at } }))) as unknown as DeltaSnapshot['receipts']
  return classifySnapshot(s).filter((r) => r.kind === 'freight-po')[0]
}

test('FREIGHT: the goods PO state at the cut-off comes from its goods receipts', () => {
  const st = (over: Record<string, unknown>) => {
    const g = goods(over)
    return goodsPoCutoffState(g as never, CUTOFF, new Map(((g.good_receipts ?? []) as Array<ReturnType<typeof GRN>>).map((r) => [r.id, r.received_at])))
  }
  assert.equal(st({ created_at: AFTER, good_receipts: [GRN(1, AFTER)] }), 'after-cutoff')
  assert.equal(st({ created_at: BEFORE, good_receipts: [] , receiving_status: 'Pending' }), 'after-cutoff')
  assert.equal(st({ created_at: BEFORE, good_receipts: [GRN(1, AFTER)] }), 'after-cutoff')
  assert.equal(st({ created_at: BEFORE, good_receipts: [GRN(1, BEFORE)] }), 'received-before-cutoff')
  assert.equal(st({ created_at: BEFORE, status: 'Closed', receiving_status: 'PartiallyReceived', good_receipts: [GRN(1, BEFORE)] }), 'received-before-cutoff')
  assert.equal(st({ created_at: BEFORE, good_receipts: [GRN(1, BEFORE), GRN(2, AFTER)] }), 'partly-received-at-cutoff')
  assert.equal(st({ created_at: BEFORE, receiving_status: 'PartiallyReceived', good_receipts: [GRN(1, BEFORE)] }), 'partly-received-at-cutoff')
  assert.equal(st({ created_at: BEFORE, good_receipts: [GRN(1, BEFORE), GRN(2, '2026-12-20T00:00:00Z', 'Draft')] }), 'received-before-cutoff')
  assert.equal(st({ created_at: BEFORE, good_receipts: [GRN(1, '0001-01-01T00:00:00')] }), 'unknown')
})
test('FREIGHT case 1: a goods PO created after the cut-off: copied, linked, spread over what IMS receives (revalue)', () => {
  const r = withFreight([goods({ created_at: AFTER, good_receipts: [GRN(1, AFTER)] })])
  assert.equal(r.class, 'apply-freight-po')
  assert.equal(r.freight?.mode, 'revalue')
  assert.deepEqual(r.freight?.goodsPos, [{ id: '200', number: 'G200', state: 'after-cutoff' }])
  assert.deepEqual(r.freight?.costLines, [{ description: 'Shipping', amount: 40 }])
  assert.equal(r.supplier?.name, 'Acme')
})
test('FREIGHT case 2: the goods PO was fully received BEFORE the cut-off: report-only, not copied and not linked (a link cannot be kept out of later landed-cost recalculations)', () => {
  const r = withFreight([goods({ created_at: BEFORE, good_receipts: [GRN(1, BEFORE)] })])
  assert.equal(r.class, 'report-only')
  assert.equal(r.freight, undefined)
  assert.match(r.reason, /fully received before the cut-off.*may already include.*spread it over layers anyway/)
})
test('FREIGHT: a goods receipt is dated by its AUTHORISATION time, not the editable received_at (backdated before the cut-off, authorised after it)', () => {
  const g = goods({ created_at: BEFORE, good_receipts: [GRN(1, BEFORE)] })
  // received_at says before the cut-off, authorized_at says after: the receipt is applied by the receipt sync, so the goods PO is not opening stock
  const r = withFreight([g], freight(), { 1: AFTER })
  assert.equal(r.class, 'apply-freight-po')
  assert.equal(r.freight?.mode, 'revalue')
  assert.deepEqual(r.freight?.goodsPos.map((x) => x.state), ['after-cutoff'])
  // received_at after the cut-off, authorised before it: counted as received before
  const r2 = withFreight([goods({ created_at: BEFORE, good_receipts: [GRN(1, AFTER)] })], freight(), { 1: BEFORE })
  assert.equal(r2.class, 'report-only')
  assert.match(r2.reason, /fully received before the cut-off/)
  // no detail (authorisation time unavailable): never guessed from received_at
  const r3 = withFreight([g], freight(), { 1: null })
  assert.equal(r3.class, 'report-only')
  assert.match(r3.reason, /no readable time/)
})
test('FREIGHT: a cost line with no numeric price or quantity is report-only, never a zero amount', () => {
  const after = goods({ created_at: AFTER, good_receipts: [GRN(1, AFTER)] })
  for (const line of [{ price: null, quantity: 1 }, { price: 40, quantity: null }, { price: undefined, quantity: undefined }]) {
    const r = withFreight([after], freight({ custom_lines: [{ id: 1, name: 'Shipping', discount: 0, type: 'LandedCost', ...line }] }))
    assert.equal(r.class, 'report-only')
    assert.equal(r.freight, undefined)
    assert.match(r.reason, /no numeric price or quantity/)
  }
  assert.equal(withFreight([after], freight({ custom_lines: [{ id: 1, name: 'Free', quantity: 1, price: 0, discount: 0, type: 'LandedCost' }] })).class, 'apply-freight-po')
})
test('FREIGHT case 3: the goods PO was partly received at the cut-off: report-only, nothing written', () => {
  const r = withFreight([goods({ created_at: BEFORE, good_receipts: [GRN(1, BEFORE), GRN(2, AFTER)] })])
  assert.equal(r.class, 'report-only')
  assert.equal(r.freight, undefined)
  assert.match(r.reason, /partly received at the cut-off.*ordered quantity/)
})
test('FREIGHT: several goods POs, a missing link, an unlisted goods PO, a draft, tax and a credit are all report-only; the cost line discount is a percentage', () => {
  const after = goods({ created_at: AFTER, good_receipts: [GRN(1, AFTER)] })
  const after2 = goods({ id: 201, number: 'G201', created_at: AFTER, good_receipts: [GRN(1, AFTER)] })
  const two = withFreight([after, after2], freight({}, [{ id: 200, number: 'G200' }, { id: 201, number: 'G201' }]))
  assert.equal(two.class, 'report-only')
  assert.match(two.reason, /several goods POs/)
  assert.equal(withFreight([after], freight({}, [])).class, 'report-only')
  assert.match(withFreight([], freight()).reason, /not found in the Qoblex purchase order list/)
  assert.equal(withFreight([after], freight({ status: 'Draft' })).class, 'report-only')
  assert.match(withFreight([after], freight({ tax_total: 8 })).reason, /carries tax/)
  for (const tax_total of [undefined, null, '0', '8', Number.NaN]) {
    const unknown = withFreight([after], freight({ tax_total }))
    assert.equal(unknown.class, 'report-only', String(tax_total))
    assert.equal(unknown.freight, undefined)
  }
  assert.match(withFreight([after], freight({ tax_total: undefined })).reason, /no numeric tax total/)
  assert.match(withFreight([after], freight({ custom_lines: [{ name: 'Refund', quantity: 1, price: -5, discount: 0, type: 'LandedCost' }] })).reason, /credit/)
  assert.equal(withFreight([after], freight({ custom_lines: [{ name: 'Shipping', quantity: 1, price: 490, discount: 12.49, type: 'LandedCost' }] })).freight?.costLines[0].amount, 428.799)
  assert.equal(withFreight([after], freight({ custom_lines: [{ name: 'X', quantity: 1, price: 5, discount: 0, type: 'Expenses' }] })).unrecognised, true)
  assert.equal(withFreight([goods({ type: 'FreightPO', created_at: AFTER })]).unrecognised, true)
})
test('FREIGHT: the link is read from a LandedCost related order in direction Source only; a freight PO from before the cut-off is not a new freight PO', () => {
  const after = goods({ created_at: AFTER, good_receipts: [GRN(1, AFTER)] })
  assert.match(withFreight([after], freight({ related_orders: [{ id: 200, number: 'G200', link_type: 'LandedCost', direction: 'Target' }] })).reason, /linked to no goods PO/)
  const s = base()
  s.purchaseOrders = [freight({ created_at: BEFORE })]
  s.linkedGoodsPos = { '200': after } as never
  assert.deepEqual(classes(s), ['purchase-order:report-only'])
})
test('FREIGHT: a changed freight PO has another revision than the one applied (so the edit is reported, not applied again)', () => {
  const after = goods({ created_at: AFTER, good_receipts: [GRN(1, AFTER)] })
  const a = withFreight([after]).fingerprint
  const b = withFreight([after], freight({ custom_lines: [{ id: 1, name: 'Shipping', quantity: 1, price: 41, discount: 0, type: 'LandedCost' }] })).fingerprint
  assert.ok(a && b && a !== b)
  assert.equal(withFreight([after]).fingerprint, a)
})
test('a receipt authorised after the cut-off on an OLD PO applies, and the PO update it caused is not reported as an edit; any other edit is', () => {
  const s = base()
  const detail = { id: 9, number: 'G1', status: 'Authorized', location_id: 1, authorized_at: AFTER, line_items: [{ product_variant: { sku: 'S' }, quantity: 2, order_item: { id: 1 } }] }
  s.purchaseOrders = [po({ created_at: BEFORE, good_receipts: [{ id: 9, status: 'Received', location_id: 1, received_at: AFTER }] }), po({ id: 101, created_at: BEFORE })]
  s.receipts = [{ poId: 100, poNumber: 'PO1', summary: { id: 9, status: 'Received', location_id: 1, received_at: AFTER }, detail }]
  assert.deepEqual(classes(s), ['goods-receipt:apply-receipt', 'purchase-order:report-only'])
})
test('a PO synced from a sales integration is ignored; supplier returns are report-only', () => {
  const s = base()
  s.purchaseOrders = [po({ sync_summary: { integration_name: 'Mintsoft' } }), po({ id: 2, supplier_returns: [{ id: 1, status: 'Authorized' }] })]
  assert.deepEqual(classes(s), ['purchase-order:ignore-sale-or-integration', 'supplier-return:report-only', 'purchase-order:apply-new-po'])
})
test('the report counts classes, lists new suppliers once and the CSV neutralises formulas', () => {
  const s = base()
  s.purchaseOrders = [po({}), po({ id: 2, number: '=cmd' })]
  const report = buildReport({ records: classifySnapshot(s), cutoff: CUTOFF, cutoffSource: '--since', generatedAt: new Date(), requests: 3, locations: s.locations, adjustmentReasons: [] })
  assert.equal(report.counts['apply-new-po'], 2)
  assert.equal(report.newSuppliers.length, 1)
  assert.match(reportCsv(report), /'=cmd/)
})

test('the command never sends anything but GET and writes only the two report files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qoblex-delta-'))
  try {
    const methods: string[] = []
    const transport = async (url: string, init: { method: string }) => {
      methods.push(init.method)
      const p = new URL(url).pathname
      const body = p.endsWith('/locations') ? [{ id: 1, name: '1 MIL1', type: 'Warehouse' }] : p.endsWith('/adjustment_reasons') ? [] : { lines: [], count: 0 }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    const client = createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: 'k', transport, sleep: async () => {}, minIntervalMs: 0 })
    const out = path.join(dir, 'out')
    let stdout = ''
    const code = await runDeltaSyncCli(['--out', out, '--since', '2026-12-19T18:40:00Z'], { stdout: (x) => { stdout += x }, stderr: () => {} }, { client })
    assert.equal(code, 0)
    assert.ok(methods.length > 0 && methods.every((m) => m === 'GET'))
    assert.equal(JSON.parse(readFileSync(path.join(out, 'delta-report.json'), 'utf8')).mode, 'dry-run')
    assert.match(stdout, /apply-adjustment: 0/)
    // a non-GET can not even be asked of the client
    assert.equal(await runDeltaSyncCli(['--out', path.join(dir, 'x'), '--bogus'], { stdout: () => {}, stderr: () => {} }), 2)
    assert.equal(await runDeltaSyncCli(['--out', path.join(dir, 'y')], { stdout: () => {}, stderr: () => {} }, { readCutoff: async () => null }), 6)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a virtual Qoblex user is an integration: ignored; an unreadable author is report-only; the owner and the Claude API user are applied', () => {
  const s = base()
  s.users['15807'] = { id: 15807, is_virtual: false }
  s.users['25488'] = { id: 25488, is_virtual: false }
  s.adjustments = [adj({ id: 1 }, { author_id: 9 }), adj({ id: 2 }, { author_id: 404 }), adj({ id: 3 }, { author_id: 15807 }), adj({ id: 4 }, { author_id: 25488 })]
  const out = classifySnapshot(s)
  assert.deepEqual(out.map((r) => r.class), ['ignore-sale-or-integration', 'report-only', 'apply-adjustment', 'apply-adjustment'])
  assert.equal(out[0].evidence.authorIsVirtual, true)
})
test('the reason decides the IMS reason; return of goods, stock transfer and unknown reasons are report-only', () => {
  const s = base()
  s.adjustments = [adj({ id: 1, reason: 'Damaged units' }), adj({ id: 2, reason: 'Return of goods' }), adj({ id: 3, reason: 'Stock Transfer' }), adj({ id: 4, reason: 'Something new' })]
  const out = classifySnapshot(s)
  assert.deepEqual(out.map((r) => r.class), ['apply-adjustment', 'report-only', 'report-only', 'report-only'])
  assert.equal(out[0].imsReason, 'Damaged / written off')
})
test('a transfer created before the cut-off is copied whole only if it is shown not to have left its source', () => {
  const s = base()
  const t = (over: Record<string, unknown>) => ({ row: { id: 1, number: 'TR-1', status: 'Received', created_at: BEFORE, updated_at: AFTER, received_at: AFTER, source_location: { name: 'A' }, destination_location: { name: 'B' }, ...over }, detail: { id: 1, comments: null, line_items: [{ product_variant: { sku: 'S' }, quantity: 3 }] } })
  // untouched draft: provably not left; untouched in transit: left; completed after the cut-off with no record: cannot be shown; with a record: copied
  s.transfers = [t({ id: 1, status: 'Draft', updated_at: BEFORE, received_at: null }), t({ id: 2, status: 'InTransit', updated_at: BEFORE, received_at: null }), t({ id: 3 }), t({ id: 4 })]
  s.transfersNotLeftAtCutoff = new Set(['4'])
  const out = classifySnapshot(s)
  assert.deepEqual(out.map((r) => r.class), ['report-only', 'report-only', 'report-only', 'apply-transfer'])
  assert.equal(out[0].notLeftAtCutoff, true)
  assert.equal(out[1].notLeftAtCutoff, undefined)
  assert.equal(out[2].evidence.stateAtCutoff, 'unknown')
})

test('a pre-cutoff draft seen earlier that is Authorized now is report-only "authorized after cut-off", never applied; an unseen authorised one is still not listed', () => {
  const s = base()
  s.adjustmentDraftsSeen = new Set(['827309'])
  s.adjustments = [adj({ id: 827309, created_at: BEFORE }), adj({ id: 11, created_at: BEFORE })]
  const out = classifySnapshot(s)
  assert.equal(out.length, 1)
  assert.equal(out[0].class, 'report-only')
  assert.equal(out[0].sourceId, '827309')
  assert.match(out[0].reason, /^authorized after cut-off — review/)
  assert.equal(out[0].evidence.authorizedAfterCutoff, true)
  assert.equal(out[0].lines.length, 1)
})

test('a pre-cutoff draft that is still a draft is flagged to be recorded as seen', () => {
  const s = base()
  s.adjustments = [adj({ id: 827309, status: 'Draft', created_at: BEFORE })]
  const out = classifySnapshot(s)
  assert.equal(out[0].class, 'report-only')
  assert.equal(out[0].draftAtCutoff, true)
})

test('PULL keeps a pre-cutoff adjustment that is Authorized now only when it was seen as a draft, and reads its items', async () => {
  const { pullDelta } = await import('../../lib/qoblex-delta/pull.ts')
  const requested: string[] = []
  const rows = [{ id: 1, created_at: BEFORE, status: 'Authorized' }, { id: 2, created_at: BEFORE, status: 'Authorized' }, { id: 3, created_at: BEFORE, status: 'Draft' }]
  const client = {
    get: async (p: string) => { requested.push(p); return p === '/v1/account/locations' || p === '/v1/account/adjustment_reasons' ? [] : { id: 0, author_id: null } },
    getPaged: async (p: string) => { requested.push(p); return p === '/v1/adjustments' ? { records: rows, count: rows.length } : { records: [], count: 0 } },
  }
  const snap = await pullDelta(client as never, { cutoff: CUTOFF, adjustmentDraftsSeen: new Set(['2']) })
  assert.deepEqual(snap.adjustments.map((a) => a.row.id), [2, 3])
  assert.ok(requested.includes('/v1/adjustments/2/items'))
  assert.ok(!requested.includes('/v1/adjustments/1/items'))
  assert.ok(!requested.includes('/v1/adjustments/3/items'))
})

// ---- Codex round 2 -------------------------------------------------------------------------------------------------------------------------------
const grn = (id: number, over: Record<string, unknown> = {}) => ({ id, status: 'Received', location_id: 1, received_at: AFTER, ...over })
const grnDetail = { id: 9, number: 'G1', status: 'Authorized', location_id: 1, authorized_at: AFTER, line_items: [{ product_variant: { sku: 'S' }, quantity: 2, order_item: { id: 1 } }] }
const withReceipt = (poOver: Record<string, unknown>, receiptOver: Record<string, unknown> = {}) => {
  const s = base()
  s.purchaseOrders = [po({ good_receipts: [grn(9)], ...poOver })]
  s.receipts = [{ poId: 100, poNumber: 'PO1', summary: grn(9, receiptOver), detail: grnDetail }]
  return classifySnapshot(s)
}
test('a Shopify-synced PO and its receipt are ignored, like Mintsoft and WooCommerce; the PO matcher is the adjustment matcher', () => {
  for (const name of ['Shopify', 'shopify-app', 'Mintsoft', 'WooCommerce']) {
    const out = withReceipt({ sync_summary: { integration_name: name } })
    assert.deepEqual(out.map((r) => `${r.kind}:${r.class}`), ['goods-receipt:ignore-sale-or-integration', 'purchase-order:ignore-sale-or-integration'], name)
  }
  const s = base()
  s.adjustments = [adj({ id: 1, reason: 'Shopify order' }), adj({ id: 2 }, { comments: 'from Shopify' })]
  assert.deepEqual(classifySnapshot(s).map((r) => r.class), ['ignore-sale-or-integration', 'ignore-sale-or-integration'])
})
test('a PO line with an unknown price is report-only with a clear reason, and so is its receipt; never an apply', () => {
  for (const price of [null, undefined]) {
    const out = withReceipt({ line_items: [{ id: 1, product_variant: { sku: 'S' }, quantity: 2, price }] })
    assert.deepEqual(out.map((r) => `${r.kind}:${r.class}`), ['goods-receipt:report-only', 'purchase-order:report-only'])
    assert.match(out[1].reason, /line price unknown/)
    assert.match(out[0].reason, /line price unknown/)
  }
  // a zero price that IS known is still a number and stays applicable
  assert.equal(withReceipt({ line_items: [{ id: 1, product_variant: { sku: 'S' }, quantity: 2, price: 0 }] })[1].class, 'apply-new-po')
})
test('receipts on drop-ship, freight, unknown-type and draft POs are report-only, never apply-receipt', () => {
  for (const over of [{ type: 'DropShipPo' }, { drop_ship_order: { id: 1 } }, { type: 'FreightPO' }, { type: 'Weird' }, { status: 'Draft' }, { created_at: BEFORE, type: 'DropShipPo' }, { created_at: BEFORE, type: 'FreightPO' }]) {
    const out = withReceipt(over)
    const receipt = out.find((r) => r.kind === 'goods-receipt')
    assert.equal(receipt?.class, 'report-only', JSON.stringify(over))
    assert.ok(!out.some((r) => r.class === 'apply-receipt' || r.class === 'apply-new-po'), JSON.stringify(over))
  }
})
test('a receipt on a good new PO and on an old regular PO still applies', () => {
  assert.deepEqual(withReceipt({}).map((r) => r.class), ['apply-receipt', 'apply-new-po'])
  assert.equal(withReceipt({ created_at: BEFORE })[0].class, 'apply-receipt')
})
test('a receipt with no summary date but a detail authorised after the cut-off is judged on the detail; with no date at all it is report-only', () => {
  assert.equal(withReceipt({ created_at: BEFORE }, { received_at: null })[0].class, 'apply-receipt')
  const s = base()
  s.purchaseOrders = [po({ created_at: BEFORE, good_receipts: [grn(9, { received_at: null })] })]
  s.receipts = [{ poId: 100, poNumber: 'PO1', summary: grn(9, { received_at: null }), detail: { ...grnDetail, authorized_at: null } as never }]
  const out = classifySnapshot(s).filter((r) => r.kind === 'goods-receipt')
  assert.deepEqual(out.map((r) => r.class), ['report-only'])
  assert.match(out[0].reason, /no readable authorisation time/)
  // authorised before the cut-off per the detail: not a delta
  s.receipts = [{ poId: 100, poNumber: 'PO1', summary: grn(9, { received_at: null }), detail: { ...grnDetail, authorized_at: BEFORE } }]
  assert.deepEqual(classifySnapshot(s).filter((r) => r.kind === 'goods-receipt'), [])
})
test('PULL reads the receipt detail when the summary has no received_at (so authorized_at can be checked), and for a dated pre-cutoff one too (received_at proves nothing about authorisation), but not for a draft', async () => {
  const { pullDelta } = await import('../../lib/qoblex-delta/pull.ts')
  const requested: string[] = []
  const receiptQueries: unknown[] = []
  const summaries = [grn(1, { received_at: null }), grn(2, { received_at: '0001-01-01T00:00:00Z' }), grn(3, { received_at: BEFORE }), grn(4, { received_at: AFTER }), grn(5, { status: 'Draft', received_at: null })]
  const client = {
    get: async (p: string, query?: unknown) => { requested.push(p); if (p.includes('goods_receipt_notes')) receiptQueries.push(query); return p === '/v1/account/locations' || p === '/v1/account/adjustment_reasons' ? [] : { id: 0, status: 'Authorized', authorized_at: AFTER, line_items: [] } },
    getPaged: async (p: string) => ({ records: p === '/v1/purchase_orders' ? [po({ good_receipts: summaries })] : [], count: p === '/v1/purchase_orders' ? 1 : 0 }),
  }
  const snap = await pullDelta(client as never, { cutoff: CUTOFF })
  const read = requested.filter((p) => p.includes('goods_receipt_notes')).map((p) => p.split('/').pop())
  assert.deepEqual(read, ['1', '2', '3', '4'])
  // Qoblex answers `order_item: null` unless it is asked for, and the PO line id is what a receipt line is matched on.
  assert.deepEqual(receiptQueries, Array(4).fill({ expand: 'order_items' }))
  assert.equal(snap.receipts.length, 5)
})
test('PULL (source pin): the receipt details of goods POs linked from a freight PO are read even when the goods PO is outside the window, so they are dated by authorisation time', () => {
  const pull = readFileSync(path.join(process.cwd(), 'lib/qoblex-delta/pull.ts'), 'utf8')
  assert.match(pull, /const inWindow = new Set\(purchaseOrders\.map/)
  assert.match(pull, /for \(const goods of Object\.values\(linkedGoodsPos\)\)[\s\S]*?goods_receipt_notes\/\$\{summary\.id\}/)
})

// ---- a regular PO's own shipping and discount -------------------------------------------------------------------------------------------------------------------------
const costLine = (name: string, price: number) => ({ id: 1, name, quantity: 1, price, discount: 0, type: 'LandedCost' })
const newPo = (over: Record<string, unknown>) => {
  const s = base()
  s.purchaseOrders = [po({ custom_lines: [costLine('Shipping', 20), costLine('Discount', -3.5)], tax_total: 0, total: 22.5, currency_exchange_rate: 1, ...over })]
  return classifySnapshot(s)[0]
}

test('a new regular PO carries its shipping and discount as one net cost, and a total the lines do not explain is flagged', () => {
  const rec = newPo({})
  assert.equal(rec.class, 'apply-new-po')
  assert.deepEqual(rec.costLine, { amount: 16.5, description: 'Shipping 20.00 less discount 3.50', shipping: true })
  assert.equal(rec.evidence.qoblexTotal, 22.5)
  assert.doesNotMatch(rec.reason, /CHECK/)
  assert.match(newPo({ total: 40 }).reason, /CHECK: Qoblex totals 40\.00 but its lines and cost lines add to 22\.50/)
  assert.equal(newPo({ custom_lines: [], total: 6 }).costLine, undefined)
  // Qoblex states the total in the base currency: 22.50 dollars at 1.25 is 18.00.
  const usd = newPo({ currency: 'USD', total: 18, currency_exchange_rate: 1.25 })
  assert.equal(usd.evidence.qoblexTotal, 22.5)
  assert.doesNotMatch(usd.reason, /CHECK/)
  assert.match(newPo({ currency: 'USD', total: 22.5, currency_exchange_rate: 1.25 }).reason, /CHECK: Qoblex totals 28\.125/)
  const noRate = newPo({ currency: 'USD', total: 18, currency_exchange_rate: null })
  assert.deepEqual([noRate.evidence.qoblexTotal, noRate.evidence.totalCheck], [null, 'unchecked'])
})

test('a new regular PO whose cost lines cannot be carried is report-only, never copied without them', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ custom_lines: [costLine('Discount', -3.5)] }, /net to -3\.50/],
    [{ tax_total: 4 }, /tax/],
    [{ tax_total: undefined }, /tax/],
    [{ custom_lines: [{ ...costLine('Shipping', 20), type: 'Other' }] }, /type/],
  ]
  for (const [over, reason] of cases) {
    const rec = newPo(over)
    assert.equal(rec.class, 'report-only', String(reason))
    assert.match(rec.reason, reason)
    assert.match(rec.reason, /enter it in IMS by hand/)
    assert.equal(rec.costLine, undefined)
  }
})

test('cost lines of orders IMS already holds: compared by NET amount with what IMS carries now, reported, never applied', () => {
  const orders = [po({ number: 'POQ1', custom_lines: [costLine('Shipping', 20), costLine('Discount', -3.5)] }), po({ id: 2, number: 'PO2', custom_lines: [] })] as unknown as DeltaSnapshot['purchaseOrders']
  const compare = (ims: Array<[string, number]>) => costDifferenceRecords(orders, new Map(ims.map(([ref, directFreightForeign]) => [ref, { directFreightForeign }])))
  assert.deepEqual(compare([['QBX-POQ1', 16.5], ['PO2', 0]]), [], 'the right net amount is quiet, whatever it is described as')
  assert.deepEqual(compare([]), [], 'an order IMS does not hold is not compared')
  const [missing, extra] = compare([['QBX-POQ1', 0], ['PO2', 5]])
  assert.equal(missing.class, 'report-only')
  assert.equal(missing.reason, 'cost lines differ on QBX-POQ1: Qoblex nets 16.50 GBP, IMS carries 0.00 GBP; not changed, correct it in IMS by hand')
  assert.match(extra.reason, /differ on PO2: Qoblex nets 0\.00 GBP, IMS carries 5\.00/)
})

test('the command compares the cost lines with IMS when it has one (not on a --since dry run)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qoblex-delta-cost-'))
  try {
    const old = po({ number: 'POQ1', created_at: BEFORE, last_updated_at: BEFORE, custom_lines: [costLine('Shipping', 20)] })
    const transport = async (url: string) => {
      const p = new URL(url).pathname
      const body = p.endsWith('/locations') ? [{ id: 1, name: '1 MIL1', type: 'Warehouse' }] : p.endsWith('/adjustment_reasons') ? []
        : p === '/v1/purchase_orders' && new URL(url).searchParams.get('page') === '0' ? { lines: [old], count: 1 } : { lines: [], count: p === '/v1/purchase_orders' ? 1 : 0 }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    const client = () => createQoblexClient({ baseUrl: 'https://api.qoblex.com', apiKey: 'k', transport, sleep: async () => {}, minIntervalMs: 0 })
    const asked: string[][] = []
    const readOrderCosts = async (references: string[]) => { asked.push(references); return new Map([['QBX-POQ1', { directFreightForeign: 0 }]]) }
    const run = async (name: string, args: string[]) => {
      const out = path.join(dir, name)
      let stderr = ''
      const code = await runDeltaSyncCli(['--out', out, ...args], { stdout: () => {}, stderr: (x) => { stderr += x } }, { client: client(), readCutoff: async () => CUTOFF, readOrderCosts, readNotLeft: async () => new Set<string>(), readDraftsSeen: async () => new Set<string>() })
      assert.equal(code, 0, stderr)
      return readFileSync(path.join(out, 'delta-report.json'), 'utf8')
    }
    assert.match(await run('ims', []), /cost lines differ on QBX-POQ1: Qoblex nets 20\.00/)
    assert.deepEqual(asked, [['POQ1', 'QBX-POQ1']])
    assert.doesNotMatch(await run('since', ['--since', '2026-12-19T18:40:00Z']), /cost lines differ/)
    assert.equal(asked.length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
