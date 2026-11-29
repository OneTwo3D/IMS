import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

/**
 * Source guards (the actions need a live db, so the wiring is asserted on the source, like tests/products/bom-recipe.test.ts).
 * The values themselves are covered behaviourally in production-order-fx.test.ts.
 */
async function read(rel: string): Promise<string> {
  return readFile(path.join(process.cwd(), rel), 'utf8')
}

function body(src: string, start: string, end: string): string {
  const from = src.indexOf(start)
  assert.ok(from >= 0, `missing ${start}`)
  const to = src.indexOf(end, from)
  assert.ok(to > from, `missing ${end}`)
  return src.slice(from, to)
}

// [mutation: delete the spread in createManufacturingOrder's productionOrder.create data]
test('createManufacturingOrder writes the resolved currency + rate into create.data and the activity metadata', async () => {
  const src = await read('app/actions/manufacturing.ts')
  const fn = body(src, 'export async function createManufacturingOrder', "return { success: true, id: orderId }")
  const create = body(fn, 'tx.productionOrder.create', 'select: { id: true }')
  assert.match(create, /\.\.\.productionOrderFxCreateData\(fx, baseCurrency\)/)
  const activity = body(fn, 'await logActivity', "revalidatePath('/manufacturing')")
  assert.match(activity, /\.\.\.productionOrderFxActivityMetadata\(fx\)/)
  assert.match(fn, /resolveProductionOrderFx\(db, \{[\s\S]*?expectedFxRate: input\.expectedFxRate/)
})

test('cost-line edits pass the stored Decimal rate, not Number()', async () => {
  const src = await read('app/actions/manufacturing.ts')
  assert.match(src, /parseManufacturingCostLines\(lines, po\.fxRateToBase\)/)
  assert.doesNotMatch(src, /parseManufacturingCostLines\([^)]*Number\(/)
})

// [mutation: drop the currency from the reorder create data / select]
test('createReorderMOs inherits the latest order currency through resolveProductionOrderFx and skips on a refusal', async () => {
  const src = await read('app/actions/forecasting.ts')
  const fn = body(src, 'export async function createReorderMOs', 'return { success: true, moCount, skipped }')
  assert.match(fn, /select: \{ outputProductId: true, warehouseId: true, manufacturerId: true, currency: true \}/)
  assert.match(fn, /resolveReorderCandidateFx\(candidate, \(\) => resolveProductionOrderFx\(db, \{ currency: latest\?\.currency, baseCurrency/)
  assert.match(fn, /outcome\.kind === 'unavailable'\) \{[\s\S]*?fxSkipped\.push\(outcome\.skip\)[\s\S]*?continue/)
  assert.match(fn, /\.\.\.productionOrderFxCreateData\(fx, baseCurrency\)/)
})

test('createReorderMOs lists the fx-skipped products in the skipped result and the audit row', async () => {
  const src = await read('app/actions/forecasting.ts')
  const fn = body(src, 'export async function createReorderMOs', 'return { success: true, moCount, skipped }')
  assert.match(fn, /skipped\.push\(\.\.\.fxSkipped, \.\.\.fxLookupFailures\)/)
  // reorder 'created' activity carries the same fx provenance as the dialog path
  assert.match(body(fn, "action: 'created'", 'moCount += 1'), /\.\.\.productionOrderFxActivityMetadata\(fx\)/)
})

test('a throwing rate lookup is its own reason (sanitised detail), one aggregated ERROR row, the skip log is written even on a failed run', async () => {
  const src = await read('app/actions/forecasting.ts')
  const fn = body(src, 'export async function createReorderMOs', 'return { success: true, moCount, skipped }')
  assert.match(fn, /outcome\.kind === 'failed'[\s\S]*?fxLookupFailures\.push\(outcome\.skip\)/)
  assert.match(fn, /summariseReorderFxRun\(\{ moCount, failures: fxLookupFailures \}\)/)
  assert.match(fn, /level: 'ERROR'/)
  // the skip log precedes the failure return
  assert.ok(fn.indexOf("action: 'reorder_mos_skipped'") < fn.indexOf('if (fxRun.error) return { success: false'))
})

test('the reorder client shows the grouped skip note, also when the run failed', async () => {
  const src = await read('app/(dashboard)/analytics/reorder/reorder-actions-client.tsx')
  assert.match(src, /const skipNote = formatReorderSkipNote\(result\.skipped \?\? \[\]\)/)
  assert.match(src, /`MO generation failed: \$\{result\.error \?\? 'unknown error'\}\$\{skipNote\}`/)
})

test('no Number() in the production-order rate path (the Decimal rate is stored and parsed exactly)', async () => {
  const src = await read('lib/domain/manufacturing/production-order-fx.ts')
  assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, ''), /(?<!to)Number\(/)
})

test('getCurrencies computes `usable` with the real resolver only on request; the dialog asks for it, uses the pure decision and backstop, resets the picked flag per product and drops a late pre-fill', async () => {
  const actions = await read('app/actions/currencies.ts')
  const fn = body(actions, 'export async function getCurrencies', 'export async function getFormFxRate')
  assert.match(fn, /if \(options\.withUsable\) \{\s+try \{\s+outcomes = await resolveFxRatesToBase\(db/)
  assert.match(fn, /options\.withUsable \? \{ usable: c\.code === baseCurrency \|\| outcomes\.get\(c\.code\)\?\.ok === true \}/)
  const dialog = await read('app/(dashboard)/manufacturing/manufacturing-client.tsx')
  assert.match(dialog, /getCurrencies\(true, \{ withUsable: true \}\)/)
  assert.match(dialog, /decideCurrencyDefault\(/)
  assert.match(dialog, /missingRateBackstop\(\{[\s\S]*?setRejectedCurrencies[\s\S]*?setCurrencyNote\(backstop\.note\)/)
  assert.match(dialog, /manufacturerPickedRef\.current = false\n\s+let cancelled = false\n\s+getLastManufacturer/)
  assert.match(dialog, /let cancelled = false\n\s+getLastManufacturer[\s\S]*?!cancelled && id && !manufacturerPickedRef\.current/)
})

test('the other getCurrencies callers do not ask for the usable verdict', async () => {
  for (const rel of ['app/(dashboard)/sales/page.tsx', 'app/(dashboard)/purchase-orders/page.tsx', 'app/(dashboard)/sync/page.tsx']) {
    assert.doesNotMatch(await read(rel), /withUsable/)
  }
})
