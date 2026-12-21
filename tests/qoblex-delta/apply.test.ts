/**
 * Qoblex delta sync, APPLY side: the exactly-once rule, the order, the refusal paths, the reason and location tables, and the held-outbound census.
 * The IMS ports are faked, so these tests pin the orchestration; the ports themselves are exercised by the stage rehearsal.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { applyOrder, applyRecords, receiptEventInstant, revisionOf, type AppliedRow, type ApplyPorts, type PortResult } from '../../lib/qoblex-delta/apply.ts'
import { QOBLEX_LOCATION_TO_WAREHOUSE_CODE, warehouseCodeForLocation } from '../../lib/qoblex-delta/locations.ts'
import { QOBLEX_REASON_TABLE, reasonKey, reasonRule } from '../../lib/qoblex-delta/reasons.ts'
import type { DeltaRecord } from '../../lib/qoblex-delta/types.ts'

const CUT = new Date('2026-12-19T18:40:00Z')
const rec = (over: Partial<DeltaRecord>): DeltaRecord => ({ class: 'apply-adjustment', kind: 'adjustment', sourceId: '1', number: '1', revision: '2026-12-20T09:00:00Z', reason: 'x', evidence: { createdAt: '2026-12-20T09:00:00Z' }, lines: [], ...over })

function fakePorts(options: { fail?: Set<string>; skip?: Set<string>; throws?: Set<string>; prior?: AppliedRow[] } = {}) {
  const table = new Map<string, AppliedRow>((options.prior ?? []).map((r) => [`${r.sourceKind}:${r.sourceId}`, r]))
  const calls: string[] = []
  const observed: string[] = []
  const write = (kind: string) => async (r: DeltaRecord, revision: string | null): Promise<PortResult> => {
    calls.push(`${kind}:${r.sourceId}`)
    if (options.throws?.has(r.sourceId)) throw new Error('boom')
    if (options.skip?.has(r.sourceId)) return { ok: false, skip: true, reason: 'SKU not in IMS: X' }
    if (options.fail?.has(r.sourceId)) return { ok: false, skip: false, reason: 'refused' }
    table.set(`${r.kind}:${r.sourceId}`, { sourceKind: r.kind, sourceId: r.sourceId, sourceRevision: revision, imsRef: `ims-${r.sourceId}` })
    return { ok: true, imsRef: `ims-${r.sourceId}` }
  }
  const ports: ApplyPorts = {
    findApplied: async (k, id) => table.get(`${k}:${id}`) ?? null,
    applyAdjustment: write('adj'),
    applyNewPurchaseOrder: write('po'),
    applyReceipt: write('grn'),
    applyFreightPurchaseOrder: write('frt'),
    applyTransfer: write('tr'),
    recordObservation: async (k, id, _rev, cutoff) => { observed.push(`${k}:${id}`); table.set(`${k}:${id}`, { sourceKind: k, sourceId: id, sourceRevision: null, imsRef: cutoff.toISOString() }) },
  }
  return { ports, calls, observed, table }
}

test('every class is applied by its own port, new purchase orders first, then by event time', async () => {
  const { ports, calls } = fakePorts()
  const records = [
    rec({ class: 'apply-transfer', kind: 'transfer', sourceId: '5', evidence: { receivedAt: '2026-12-20T12:00:00Z' } }),
    rec({ class: 'apply-receipt', kind: 'goods-receipt', sourceId: '4', evidence: { authorizedAt: '2026-12-20T10:00:00Z' } }),
    rec({ class: 'apply-adjustment', sourceId: '3', evidence: { createdAt: '2026-12-20T09:00:00Z' } }),
    rec({ class: 'apply-new-po', kind: 'purchase-order', sourceId: '2', evidence: { createdAt: '2026-12-20T11:00:00Z' }, fingerprint: 'f' }),
    rec({ class: 'report-only', kind: 'purchase-order', sourceId: '9' }),
    rec({ class: 'ignore-sale-or-integration', sourceId: '8' }),
  ]
  const out = await applyRecords(records, ports, CUT)
  assert.deepEqual(calls, ['po:2', 'adj:3', 'grn:4', 'tr:5'])
  assert.deepEqual(out.map((o) => o.status), ['applied', 'applied', 'applied', 'applied'])
  assert.equal(applyOrder(records).length, 4)
})

test('EXACTLY ONCE: a second run over the same records applies nothing', async () => {
  const { ports, calls } = fakePorts()
  const records = [rec({ sourceId: '1' }), rec({ class: 'apply-new-po', kind: 'purchase-order', sourceId: '2', fingerprint: 'f1' }), rec({ class: 'apply-receipt', kind: 'goods-receipt', sourceId: '3' }), rec({ class: 'apply-transfer', kind: 'transfer', sourceId: '4' })]
  assert.deepEqual((await applyRecords(records, ports, CUT)).map((o) => o.status), ['applied', 'applied', 'applied', 'applied'])
  const before = calls.length
  const second = await applyRecords(records, ports, CUT)
  assert.deepEqual(second.map((o) => o.status), ['already-applied', 'already-applied', 'already-applied', 'already-applied'])
  assert.equal(calls.length, before, 'no port write on the second run')
})

test('a CHANGED revision of an applied record is reported, never applied again; a purchase order is judged by its fingerprint, not its last_updated_at', async () => {
  const { ports, calls } = fakePorts({ prior: [{ sourceKind: 'transfer', sourceId: '1', sourceRevision: 'old', imsRef: 'QBX-1' }, { sourceKind: 'purchase-order', sourceId: '2', sourceRevision: 'same', imsRef: 'PO' }, { sourceKind: 'purchase-order', sourceId: '3', sourceRevision: 'old-fp', imsRef: 'PO3' }] })
  const out = await applyRecords([
    rec({ class: 'apply-transfer', kind: 'transfer', sourceId: '1', revision: 'new' }),
    rec({ class: 'apply-new-po', kind: 'purchase-order', sourceId: '2', revision: 'moved-by-a-receipt', fingerprint: 'same' }),
    rec({ class: 'apply-new-po', kind: 'purchase-order', sourceId: '3', revision: 'x', fingerprint: 'new-fp' }),
  ], ports, CUT)
  // new purchase orders are applied (here: judged) first
  assert.deepEqual(out.map((o) => `${o.kind}:${o.sourceId}:${o.status}`), ['purchase-order:2:already-applied', 'purchase-order:3:changed-after-apply', 'transfer:1:changed-after-apply'])
  assert.equal(calls.length, 0)
  assert.equal(revisionOf(rec({ kind: 'purchase-order', fingerprint: 'fp', revision: 'r' })), 'fp')
  assert.equal(revisionOf(rec({ revision: 'r' })), 'r')
})

test('refusals: a skip or a failure or a throw holds back only that record, and nothing is recorded as applied for it', async () => {
  const { ports, table } = fakePorts({ skip: new Set(['1']), fail: new Set(['2']), throws: new Set(['3']) })
  const out = await applyRecords([rec({ sourceId: '1' }), rec({ sourceId: '2' }), rec({ sourceId: '3' }), rec({ sourceId: '4' })], ports, CUT)
  assert.deepEqual(out.map((o) => o.status), ['skipped', 'failed', 'failed', 'applied'])
  assert.equal(out[0].reason, 'SKU not in IMS: X')
  assert.deepEqual([...table.keys()], ['adjustment:4'])
  // retried next run: the three that were held back are tried again, the applied one is not
  const next = await applyRecords([rec({ sourceId: '1' }), rec({ sourceId: '4' })], ports, CUT)
  assert.deepEqual(next.map((o) => o.status), ['skipped', 'already-applied'])
})

test('a transfer seen not to have left its source at the cut-off is recorded once, as an observation', async () => {
  const { ports, observed } = fakePorts()
  const r = rec({ class: 'report-only', kind: 'transfer', sourceId: '77', notLeftAtCutoff: true })
  assert.deepEqual((await applyRecords([r], ports, CUT)).map((o) => o.status), ['observed'])
  assert.deepEqual((await applyRecords([r], ports, CUT)).map((o) => o.status), [])
  assert.deepEqual(observed, ['transfer-at-cutoff:77'])
})

test('a pre-cutoff draft adjustment is recorded once, as an observation, so its later authorisation is reported', async () => {
  const { ports, observed } = fakePorts()
  const r = rec({ class: 'report-only', kind: 'adjustment', sourceId: '827309', draftAtCutoff: true })
  assert.deepEqual((await applyRecords([r], ports, CUT)).map((o) => o.status), ['observed'])
  assert.deepEqual((await applyRecords([r], ports, CUT)).map((o) => o.status), [])
  assert.deepEqual(observed, ['adjustment-draft-at-cutoff:827309'])
})

test('an observation bound to ANOTHER cut-off is not valid: it is recorded again against the new cut-off (transfer and draft adjustment)', async () => {
  const OTHER = new Date('2026-12-20T08:00:00Z')
  const { ports, observed, table } = fakePorts({ prior: [
    { sourceKind: 'transfer-at-cutoff', sourceId: '77', sourceRevision: null, imsRef: OTHER.toISOString() },
    { sourceKind: 'adjustment-draft-at-cutoff', sourceId: '5', sourceRevision: null, imsRef: null },
  ] })
  const t = rec({ class: 'report-only', kind: 'transfer', sourceId: '77', notLeftAtCutoff: true })
  const a = rec({ class: 'report-only', kind: 'adjustment', sourceId: '5', draftAtCutoff: true })
  assert.deepEqual((await applyRecords([t, a], ports, CUT)).map((o) => o.status), ['observed', 'observed'])
  assert.deepEqual(observed, ['transfer-at-cutoff:77', 'adjustment-draft-at-cutoff:5'])
  assert.equal(table.get('transfer-at-cutoff:77')?.imsRef, CUT.toISOString())
  assert.deepEqual((await applyRecords([t, a], ports, CUT)).map((o) => o.status), [], 'now bound to this cut-off, so nothing more to record')
})

test('REASON TABLE: the owner ruling, exactly, matched without regard to case or spacing', () => {
  const imsFor = (name: string) => { const rule = reasonRule(name); return rule?.kind === 'map' ? rule.imsReason : rule?.kind ?? null }
  assert.equal(imsFor('Manual Update'), 'Stock count correction')
  assert.equal(imsFor('Stocktake'), 'Stock count correction')
  assert.equal(imsFor('Stock take'), 'Stock count correction')
  assert.equal(imsFor('User error'), 'Stock count correction')
  assert.equal(imsFor('Damaged units'), 'Damaged / written off')
  assert.equal(imsFor('Shrinkage Theft'), 'Damaged / written off')
  assert.equal(imsFor('Promotional goods'), 'Marketing sample / giveaway')
  assert.equal(imsFor('Return of goods'), 'never')
  assert.equal(imsFor('Stock Transfer'), 'never')
  assert.equal(imsFor('  damaged   UNITS '), 'Damaged / written off')
  assert.equal(imsFor('stock TAKE'), 'Stock count correction')
  assert.equal(reasonRule('Anything else'), null)
  assert.equal(reasonRule(null), null)
  assert.equal(reasonKey(' A  b '), 'a b')
  assert.equal(QOBLEX_REASON_TABLE.length, 9)
})

test('LOCATION TABLE: the five stock locations map to warehouse codes, the trailing space and the billing location are handled', () => {
  assert.deepEqual(QOBLEX_LOCATION_TO_WAREHOUSE_CODE.map(([, code]) => code), ['MIL1', 'CBG', 'RES', 'QAR', 'RXT2'])
  assert.equal(warehouseCodeForLocation('4 Quarantaine Cambridge '), 'QAR')
  assert.equal(warehouseCodeForLocation('1 mil1'), 'MIL1')
  assert.equal(warehouseCodeForLocation('Cambridge'), null)
  assert.equal(warehouseCodeForLocation(undefined), null)
})

// ---- HELD OUTBOUND, proved over the source ----------------------------------------------------------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')
function body(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}(`)
  assert.ok(start >= 0, `${name} exists`)
  const next = source.indexOf('\nexport async function ', start + 10)
  return source.slice(start, next === -1 ? undefined : next)
}

test('HELD OUTBOUND: in every action the sync calls, each stock-push enqueue and cache refresh is skipped for the system actor, and every permission check is', () => {
  const guard = /system\?\.systemImportToken !== SYSTEM_IMPORT/
  const targets: Array<[string, string[]]> = [
    ['app/actions/purchase-orders.ts', ['receivePurchaseOrder', 'advancePoStatus', 'createFreightPo']],
    ['app/actions/transfers.ts', ['createTransfer', 'dispatchTransfer', 'receiveTransfer']],
    ['app/actions/suppliers.ts', ['createSupplier']],
  ]
  for (const [file, names] of targets) {
    const source = read(file)
    for (const name of names) {
      const fn = body(source, name)
      for (const line of fn.split('\n')) {
        if (/\benqueueStockSync\(|\brevalidatePath\(|\brequirePermission\(/.test(line) && !/^\s*(\/\/|\*)/.test(line) && !line.includes('Awaited<ReturnType<typeof requirePermission>>')) {
          const idx = fn.indexOf(line)
          // the guard is on the same line, or on the line / block opener immediately above
          const window = fn.slice(Math.max(0, idx - 260), idx + line.length)
          assert.ok(guard.test(line) || guard.test(window), `${file}:${name}: unguarded outbound or permission call: ${line.trim()}`)
        }
      }
    }
  }
})

test('HELD OUTBOUND: the apply module reaches no connector and no outbound queue', () => {
  const source = read('lib/qoblex-delta/apply-ims.ts') + read('lib/qoblex-delta/apply.ts')
  for (const forbidden of ['mintsoft', 'shiphero', 'woocommerce', 'xero', 'shopping', 'enqueueStockSync', 'connectorFetch', 'fetch\\(']) {
    assert.ok(!new RegExp(forbidden, 'i').test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')), `apply modules mention ${forbidden}`)
  }
})

test('RECEIPT FX is pinned to the receipt event: the Qoblex authorisation time, else its received time, else no receipt', () => {
  assert.equal(receiptEventInstant(rec({ kind: 'goods-receipt', revision: '2026-12-20T10:00:00Z', evidence: { authorizedAt: '2026-12-20T09:30:00.123Z' } }))?.toISOString(), '2026-12-20T09:30:00.123Z')
  assert.equal(receiptEventInstant(rec({ kind: 'goods-receipt', revision: '2026-12-20T10:00:00Z', evidence: {} }))?.toISOString(), '2026-12-20T10:00:00.000Z')
  assert.equal(receiptEventInstant(rec({ kind: 'goods-receipt', revision: '0001-01-01T00:00:00', evidence: {} })), null)
  assert.equal(receiptEventInstant(rec({ kind: 'goods-receipt', revision: null, evidence: {} })), null)
  assert.equal(receiptEventInstant(rec({ kind: 'goods-receipt', revision: 'not a date', evidence: {} })), null)
})

test('RECEIPT FX: the action honours a receipt instant ONLY for a system actor, and the port refuses a missing rate for that instant', () => {
  const action = body(read('app/actions/purchase-orders.ts'), 'receivePurchaseOrder')
  assert.match(action, /const receiptInstant = system\?\.systemImportToken === SYSTEM_IMPORT && options\?\.receiptAt instanceof Date/)
  assert.equal((action.match(/new Date\(\)/g) ?? []).length >= 1, true)
  const port = read('lib/qoblex-delta/apply-ims.ts')
  assert.match(port, /receiptAt = receiptEventInstant\(rec\)/)
  assert.match(port, /getFxRateToBase\(db, \{[^}]*asOf: receiptAt/)
  assert.match(port, /isMissingFxRateError\(error\)\) throw error\n\s*return refuse\(/)
  assert.match(port, /idempotencyToken: `qoblex-grn-\$\{rec\.sourceId\}`, receiptAt/)
})

test('TABLE CLASS: the exactly-once table may hold rows during a resume or rehearsal (it grows after go-live)', async () => {
  const { TABLE_CLASSES } = await import('../../lib/first-load/apply/table-classes.ts')
  assert.equal(TABLE_CLASSES.qoblex_delta_applied?.kind, 'CONFIG_ALLOWED')
})

// ---- freight POs ----------------------------------------------------------------------------------------------------------------------------------------------------
const freightRec = (over: Partial<DeltaRecord> = {}): DeltaRecord => rec({ class: 'apply-freight-po', kind: 'freight-po', sourceId: '300', number: 'F300', fingerprint: 'fp1', evidence: { createdAt: '2026-12-20T11:00:00Z' }, ...over })

test('FREIGHT: applied after the receipts (its goods are in IMS by then), once, and an edit afterwards is reported, not applied', async () => {
  const { ports, calls } = fakePorts()
  const records = [freightRec(), rec({ class: 'apply-receipt', kind: 'goods-receipt', sourceId: '4', evidence: { authorizedAt: '2026-12-21T10:00:00Z' } }), rec({ class: 'apply-new-po', kind: 'purchase-order', sourceId: '2', fingerprint: 'f', evidence: { createdAt: '2026-12-22T11:00:00Z' } })]
  assert.deepEqual((await applyRecords(records, ports, CUT)).map((o) => o.status), ['applied', 'applied', 'applied'])
  assert.deepEqual(calls, ['po:2', 'grn:4', 'frt:300'])
  const again = await applyRecords(records, ports, CUT)
  assert.deepEqual(again.map((o) => o.status), ['already-applied', 'already-applied', 'already-applied'])
  assert.equal(calls.length, 3)
  const edited = await applyRecords([freightRec({ fingerprint: 'fp2' })], ports, CUT)
  assert.equal(edited[0].status, 'changed-after-apply')
  assert.equal(calls.length, 3)
})
test('FREIGHT: a goods PO that is not in IMS skips the record with its reason and it is retried (and applied) on the next run', async () => {
  let present = false
  const { ports, table } = fakePorts()
  const inner = ports.applyFreightPurchaseOrder
  ports.applyFreightPurchaseOrder = async (r, revision) => (present ? inner(r, revision) : { ok: false, skip: true, reason: 'the goods purchase order G200 is not in IMS yet' })
  const first = await applyRecords([freightRec()], ports, CUT)
  assert.equal(first[0].status, 'skipped')
  assert.match(first[0].reason ?? '', /not in IMS yet/)
  assert.equal(table.size, 0)
  present = true
  assert.equal((await applyRecords([freightRec()], ports, CUT))[0].status, 'applied')
})
test('FREIGHT: a link-only copy is reported as applied with its no-revaluation reason', async () => {
  const { ports } = fakePorts()
  ports.applyFreightPurchaseOrder = async () => ({ ok: true, imsRef: 'F300', note: 'report-only valuation: fully received before the cut-off' })
  const out = await applyRecords([freightRec()], ports, CUT)
  assert.equal(out[0].status, 'applied')
  assert.match(out[0].reason ?? '', /report-only valuation/)
})
test('FREIGHT port (source pins): writes through createFreightPo under the system actor, never revalues in link-only mode, and records the freight row and a link row per goods PO', () => {
  const port = read('lib/qoblex-delta/apply-ims.ts')
  assert.match(port, /createFreightPo\(\{[\s\S]*?\}, system, \{ reference: rec\.number, fxRateAsOf: createdAt, skipRecalculation: plan\.mode === 'link-only' \}\)/)
  assert.match(port, /is not in IMS yet`\)/)
  assert.match(port, /record\(tx, 'freight-po', rec\.sourceId, revision, rec\.number\)/)
  assert.match(port, /record\(tx, 'freight-link', rec\.sourceId, revision, [^\n]*, g\.id\)/)
  const action = body(read('app/actions/purchase-orders.ts'), 'createFreightPo')
  assert.match(action, /const sys = session === null \? systemOptions : undefined/)
  assert.match(action, /if \(sys\?\.skipRecalculation\) return \{ po, landedResult: null \}/)
})
