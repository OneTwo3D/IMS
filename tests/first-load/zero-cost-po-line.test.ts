/**
 * A 100% line discount loads a purchase-order line at a net unit cost of ZERO. That is a warning (ZERO_COST_PO_LINE) the operator must accept by name in the apply
 * manifest (acceptZeroCostPoLines), exactly as zero-cost opening stock is accepted (acceptZeroCost). The discount amount itself is the purchase-order form's rule over the
 * FLOAT product qty x price (one shared function, parseDiscountInput / percentDiscountOfTotal).
 *
 * Every arm names the mutation that turns it red.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDiscountInput } from '../../lib/domain/purchasing/parse-discount.ts'
import { digestableManifest, normaliseZeroCostPoLineEntry, parseApplyManifest } from '../../lib/first-load/apply/manifest.ts'
import { WAREHOUSES, loadOk, manifestText, prepareSynthetic, preparedFiles, problemsOf, syntheticDatasets } from './apply-helpers.ts'
import { ds, findingCodes, precondition, product, rowsOf, run } from './helpers.ts'

const ZERO_LINE_KEY = 'QBX-ZQSENT-PO-5003|ZQSENT-OAK-BOARD'

function withZeroCostLine() {
  const datasets = syntheticDatasets()
  const base = datasets['purchase-order-lines']!
  // the synthetic run plus one order whose only line is discounted 100%
  datasets['purchase-order-lines'] = ds('purchase-order-lines', [
    ...base.rows.map((row) => ({ ...row.values })),
    { orderKey: 'ZQSENT-PO-5003', supplierName: 'ZQSENT Timber Co', destinationWarehouseCode: 'ZQSENT-MAIN', sku: 'ZQSENT-OAK-BOARD', qtyOrdered: '4', qtyReceived: '1', unitCostForeign: '4.25', lineDiscountPercent: '100' }, // gitleaks:allow (synthetic test row)
  ])
  return preparedFiles(prepareSynthetic(datasets))
}

// [mutation: the 100% discount raises no warning / the warning is raised for any discount]
test('a 100% line discount raises ZERO_COST_PO_LINE naming the line; a smaller discount raises nothing', (t) => {
  const line = (orderKey: string, pct: string) => ({ orderKey, supplierName: 'Sup', sku: 'A', qtyOrdered: '2', qtyReceived: '0', unitCostForeign: '3', lineDiscountPercent: pct })
  const result = run({ products: ds('products', [product('A')]), 'purchase-order-lines': ds('purchase-order-lines', [line('O1', '100'), line('O2', '99.99'), line('O3', '15'), line('O4', '')]) })
  precondition(t, 'purchase-order output', rowsOf(result, 'purchase-orders').length)
  const finding = result.report.findings.find((f) => f.code === 'ZERO_COST_PO_LINE')
  assert.ok(finding, 'the warning is raised')
  assert.equal(finding.severity, 'WARNING')
  assert.deepEqual(finding.keys, ['T-O1|A'], 'only the 100% line, by the file order key and SKU')
  assert.equal(result.blocking, false, 'a warning does not block the prepare; the apply manifest must accept it')
  assert.ok(!findingCodes(run({ products: ds('products', [product('A')]), 'purchase-order-lines': ds('purchase-order-lines', [line('O2', '99.99')]) })).includes('ZERO_COST_PO_LINE'))
})

// [mutation: the transform keeps the exact decimal product instead of the form's float product]
test('the discount amount is the form\'s float-product rule (parseDiscountInput over qty x price as doubles), for a sweep of fractional quantities, prices and percentages', (t) => {
  const cases: Array<[string, string, string]> = []
  for (const qty of ['1', '3', '7', '12', '0.5', '2.5']) for (const price of ['0.57', '1.1', '3.3', '0.015', '19.99', '7.43']) for (const pct of ['12.5', '0.5', '33.333', '7.125']) cases.push([qty, price, pct])
  precondition(t, 'cases', cases.length)
  const lines = cases.map(([qty, price, pct], i) => ({ orderKey: `S${i}`, supplierName: 'Sup', sku: 'A', qtyOrdered: qty, qtyReceived: '0', unitCostForeign: price, lineDiscountPercent: pct }))
  const result = run({ products: ds('products', [product('A')]), 'purchase-order-lines': ds('purchase-order-lines', lines) })
  const byKey = new Map(rowsOf(result, 'purchase-orders').map((r) => [r.orderKey, r.lineDiscountForeign]))
  for (const [i, [qty, price, pct]] of cases.entries()) {
    assert.equal(Number(byKey.get(`T-S${i}`)), parseDiscountInput(`${pct}%`, Number(qty) * Number(price)), `${qty} x ${price} less ${pct}%`)
  }
})

test('control: the synthetic prepared run with one 100% line loads once that line is accepted by name', () => {
  const files = withZeroCostLine()
  const accepted = { acceptZeroCostPoLines: [ZERO_LINE_KEY] }
  const loaded = loadOk(files, accepted)
  assert.deepEqual(loaded.manifest.acceptZeroCostPoLines, [ZERO_LINE_KEY])
})

// [mutation: the acceptance not required / any entry accepted / the entry not matched case-insensitively]
test('zero-cost purchase-order lines: the accepted set must EQUAL the zero-cost lines of the file (a missing and an extra entry are each refused)', () => {
  const files = withZeroCostLine()
  const missing = problemsOf(files)
  assert.ok(missing.some((p) => /1 zero-cost line\(s\) \(a 100% discount\) are not accepted in the apply manifest acceptZeroCostPoLines/.test(p)), JSON.stringify(missing))
  const extra = problemsOf(files, { acceptZeroCostPoLines: [ZERO_LINE_KEY, 'qbx-zqsent-po-5001|zqsent-oak-board'] })
  assert.ok(extra.some((p) => /accepts 1 line\(s\) that are not zero-cost purchase-order lines/.test(p)), JSON.stringify(extra))
  assert.deepEqual(problemsOf(files, { acceptZeroCostPoLines: [ZERO_LINE_KEY.toLowerCase()] }), [], 'the entry is matched case-insensitively')
  // a run with no zero-cost line refuses an acceptance
  const honest = preparedFiles(prepareSynthetic())
  assert.ok(problemsOf(honest, { acceptZeroCostPoLines: [ZERO_LINE_KEY] }).some((p) => /accepts 1 line\(s\)/.test(p)))
})

test('manifest: acceptZeroCostPoLines entry shape, duplicates, and the step it needs', () => {
  assert.equal(normaliseZeroCostPoLineEntry('qbx-1|sku-a'), 'QBX-1|SKU-A')
  assert.equal(normaliseZeroCostPoLineEntry('NOBAR'), null)
  assert.equal(normaliseZeroCostPoLineEntry('|SKU'), null)
  assert.equal(normaliseZeroCostPoLineEntry('KEY|'), null)
  assert.throws(() => parseApplyManifest(manifestText({ acceptZeroCostPoLines: ['NOBAR'] })), /not "ORDERKEY\|SKU"/)
  assert.throws(() => parseApplyManifest(manifestText({ acceptZeroCostPoLines: ['A|B', 'a|b'] })), /lists a line twice/)
  assert.throws(() => parseApplyManifest(manifestText({ acceptZeroCostPoLines: 'A|B' })), /must be a list/)
  assert.throws(() => parseApplyManifest(manifestText({ steps: ['suppliers', 'products', 'opening-stock'], expectWarehouses: { 'ZQSENT-MAIN': WAREHOUSES['ZQSENT-MAIN'], 'ZQSENT-OVER': WAREHOUSES['ZQSENT-OVER'] }, acceptZeroCostPoLines: ['A|B'] })), /purchase-orders is not a step/)
})

// [mutation: the availableForPurchaseOrders flag not read / accepted as any value]
test('expectWarehouses: availableForPurchaseOrders is a boolean when given, and a destination warehouse of a purchase order must declare it true', () => {
  assert.throws(() => parseApplyManifest(manifestText({ expectWarehouses: { 'ZQSENT-MAIN': { ...WAREHOUSES['ZQSENT-MAIN'], availableForPurchaseOrders: 'yes' }, 'ZQSENT-OVER': WAREHOUSES['ZQSENT-OVER'] } })), /availableForPurchaseOrders must be true or false/)
  const honest = preparedFiles(prepareSynthetic())
  const undeclared = problemsOf(honest, { expectWarehouses: { 'ZQSENT-MAIN': { type: 'STANDARD', availableForSale: true, syncToStore: false }, 'ZQSENT-OVER': WAREHOUSES['ZQSENT-OVER'] } })
  assert.ok(undeclared.some((p) => /destination warehouse does not declare availableForPurchaseOrders: true/.test(p)), JSON.stringify(undeclared))
  const off = problemsOf(honest, { expectWarehouses: { 'ZQSENT-MAIN': { ...WAREHOUSES['ZQSENT-MAIN'], availableForPurchaseOrders: false }, 'ZQSENT-OVER': WAREHOUSES['ZQSENT-OVER'] } })
  assert.ok(off.some((p) => /destination warehouse does not declare availableForPurchaseOrders: true/.test(p)))
  assert.deepEqual(problemsOf(honest), [])
})

// [mutation: the key is always in the digest (every earlier manifest and rehearsal changes digest) / the key is never in the digest (an acceptance edit does not change it)]
test('digest: acceptZeroCostPoLines is part of the manifest digest only when it lists a line, so a manifest without any keeps the digest it had', () => {
  const none = digestableManifest(parseApplyManifest(manifestText())) as Record<string, unknown>
  assert.ok(!('acceptZeroCostPoLines' in none), 'an empty list adds no key')
  const some = digestableManifest(parseApplyManifest(manifestText({ acceptZeroCostPoLines: [ZERO_LINE_KEY] }))) as Record<string, unknown>
  assert.deepEqual(some.acceptZeroCostPoLines, [ZERO_LINE_KEY])
})

// [mutation: the problem is added for every purchase-order row of the warehouse]
test('a purchase-order warehouse that does not declare availableForPurchaseOrders is reported once, however many rows load into it', () => {
  const honest = preparedFiles(prepareSynthetic())
  const rows = (syntheticDatasets()['purchase-order-lines']?.rows.length ?? 0)
  assert.ok(rows > 1, 'precondition: more than one purchase-order row')
  const problems = problemsOf(honest, { expectWarehouses: { 'ZQSENT-MAIN': { ...WAREHOUSES['ZQSENT-MAIN'], availableForPurchaseOrders: false }, 'ZQSENT-OVER': WAREHOUSES['ZQSENT-OVER'] } })
  assert.equal(problems.filter((p) => /does not declare availableForPurchaseOrders: true/.test(p)).length, 1, JSON.stringify(problems))
})

// [mutation: the count dropped from the message / counted for the first row only / counted across all warehouses]
test('the availableForPurchaseOrders problem says how many rows load into the warehouse, without echoing any prepared-file value', () => {
  const honest = preparedFiles(prepareSynthetic())
  const ordersFile = honest.get('05-purchase-orders-001-of-001.csv')
  assert.ok(ordersFile !== undefined, 'precondition: the prepared purchase-orders file')
  const text = typeof ordersFile === 'string' ? ordersFile : Buffer.from(ordersFile).toString('utf8')
  const expected = text.split('\n').slice(1).filter((line) => line.includes('ZQSENT-MAIN')).length
  assert.ok(expected > 1, 'precondition: more than one row loads into the warehouse')
  const problems = problemsOf(honest, { expectWarehouses: { 'ZQSENT-MAIN': { ...WAREHOUSES['ZQSENT-MAIN'], availableForPurchaseOrders: false }, 'ZQSENT-OVER': WAREHOUSES['ZQSENT-OVER'] } })
  const problem = problems.find((p) => /does not declare availableForPurchaseOrders: true/.test(p)) ?? ''
  assert.match(problem, new RegExp(`${expected} purchase-order row\\(s\\) load into it`), problem)
  assert.ok(!problem.includes('ZQSENT-MAIN'), 'the warehouse code of the prepared file is not echoed')
})
