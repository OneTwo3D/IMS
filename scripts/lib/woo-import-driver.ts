/**
 * The in-application half of the WooCommerce initial-import rehearsal (scripts/rehearse-woo-import.ts).
 *
 * It runs the application's OWN code, through the application's own database client, against the
 * throwaway cluster named by DATABASE_URL in its environment, and the fake store named by
 * REHEARSAL_STORE_URL. One phase per invocation; each prints exactly one line, `REHEARSAL_DRIVER {json}`,
 * and exits 0. Any failure is a thrown error and exit 1.
 *
 *   prepare        create the IMS-side fixtures (products, stock, tax mappings, FX rate, the WooCommerce
 *                  connection settings, the order-status selection)
 *   import         run the REAL initial-import pass (`runInitialImport`), as a rehearsal (no stamp) or as the
 *                  real thing (stamp)
 *   try-start      call the button's own entry point (`startInitialImport`) and say whether it ran
 *   retry-rows     list the orders the import refused that have a durable retry row (the pending-FX queue)
 *   land-stock     put stock into IMS AFTER the import, then trigger allocation by the routes production uses
 *
 * It never contacts anything but the fake store: the connector reads its URL and credentials from the
 * settings this script wrote, exactly as it does in production.
 */
import { readFileSync } from 'node:fs'

import { db } from '@/lib/db'
import { upsertStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'
import { serializeSettingValue } from '@/lib/settings-store'
import { taxMapByRate, taxMapContradiction, type TaxMapEntry } from '@/lib/ops/woo-import-rehearsal'
import { wooVatSettingRows, type WooVatSettings } from '@/lib/ops/woo-vat-settings'

const FIXTURE_SKUS = {
  stocked: 'REH-A-STOCKED',
  unstocked: 'REH-B-UNSTOCKED',
  plenty: 'REH-C-PLENTY',
} as const

/** Stock the IMS side starts with. A is short on purpose (an order wants 50), B has none, C is plenty until the bulk orders. */
const OPENING_STOCK: Record<string, { qty: number; unitCost: number }> = {
  [FIXTURE_SKUS.stocked]: { qty: 6, unitCost: 4 },
  [FIXTURE_SKUS.plenty]: { qty: 100, unitCost: 5 },
}

/**
 * RECORDED-STORE MODE (REHEARSAL_RECORDING names a sanitised recording of the real store, scripts/record-woo-store.ts). The IMS side is then
 * built FROM the recording instead of the synthetic fixtures: one IMS product per recorded catalogue SKU (the catalogue the first load would
 * hold), stock for each, one FX rate per recorded order at that order's own rate, and no tax mapping but those of an operator's --tax-map file
 * (REHEARSAL_TAX_MAP): any other real WooCommerce rate id resolves through IMS's own resolver, which is what the report then counts.
 */
type RecordedOrderForDriver = { status: string; currency: string; date_created_gmt: string; meta_data: Array<{ key: string; value: unknown }> }
type RecordingForDriver = { orders: RecordedOrderForDriver[]; catalogue: Array<{ sku: string }> }

function loadRecording(): RecordingForDriver | null {
  const file = process.env.REHEARSAL_RECORDING
  return file ? (JSON.parse(readFileSync(file, 'utf8')) as RecordingForDriver) : null
}

/** The distinct, non-empty SKUs of the recorded catalogue. */
export function recordedSkus(recording: RecordingForDriver): string[] {
  return [...new Set(recording.catalogue.map((entry) => entry.sku).filter((sku) => sku !== ''))].sort()
}

const RECORDED_OPENING_QTY = 1000

/** The rate columns the --tax-map file states for this entry. A non-scheme category leaves no scheme posting type behind. */
function statedTaxFields(entry: Partial<TaxMapEntry>): { accountingTaxType?: string; reportingCategory?: string | null; schemePostingTaxType?: string | null; reverseCharge?: boolean } {
  const { accountingTaxType, reportingCategory, reverseCharge } = entry
  const schemePostingTaxType = entry.schemePostingTaxType !== undefined ? entry.schemePostingTaxType : reportingCategory !== undefined ? null : undefined
  return {
    ...(accountingTaxType !== undefined ? { accountingTaxType } : {}),
    ...(reportingCategory !== undefined ? { reportingCategory } : {}),
    ...(schemePostingTaxType !== undefined ? { schemePostingTaxType } : {}),
    ...(reverseCharge !== undefined ? { reverseCharge } : {}),
  }
}

/** Write the operator's --tax-map mappings, creating an IMS rate the seed does not hold. */
async function applyTaxMap(entries: TaxMapEntry[]): Promise<void> {
  // Several WooCommerce ids may name one IMS rate and split its fields between them, so each rate is written once, from all of them together.
  for (const [name, { entries: named, fields }] of taxMapByRate(entries)) {
    let rate = await db.taxRate.findFirst({ where: { name, active: true } })
    if (!rate) {
      if (fields.ratePct === undefined) throw new Error(`no active IMS tax rate is named "${name}" in a seeded database; give "ratePct" to create it`)
      rate = await db.taxRate.create({ data: { name, rate: (fields.ratePct / 100).toFixed(4), type: 'VAT', countryCode: named[0]!.externalCountry, isDefault: false, ...statedTaxFields(fields) } })
    } else {
      if (fields.ratePct !== undefined && Math.abs(Number(rate.rate) * 100 - fields.ratePct) > 0.001) throw new Error(`IMS tax rate "${name}" is ${Number(rate.rate) * 100}%, the tax map says ${fields.ratePct}%`)
      const stated = statedTaxFields(fields)
      if (Object.keys(stated).length > 0) rate = await db.taxRate.update({ where: { id: rate.id }, data: stated })
    }
    // The file was judged alone; the row it lands on (a seeded one keeps what the file does not say) is judged here.
    const contradiction = taxMapContradiction({ ratePct: Number(rate.rate) * 100, accountingTaxType: rate.accountingTaxType, reportingCategory: rate.reportingCategory, schemePostingTaxType: rate.schemePostingTaxType, reverseCharge: rate.reverseCharge })
    const judged = fields.reportingCategory !== undefined || fields.schemePostingTaxType !== undefined || fields.reverseCharge !== undefined
    if (judged && contradiction !== null) throw new Error(`the tax map makes IMS tax rate "${name}" contradictory: ${contradiction}`)
    const taxRateId = rate.id
    for (const entry of named) {
      await db.$transaction((tx) => upsertStorefrontTaxMapping(tx, { connector: 'woocommerce', externalTaxRateId: entry.externalTaxRateId }, { externalName: entry.externalName, externalCountry: entry.externalCountry, externalRatePct: entry.externalRatePct, externalClass: entry.externalClass, taxRateId }))
    }
  }
}

/**
 * The deployment's VAT settings (--vat-settings), written into the throwaway database: the settings rows, and a Xero tax-rate list proven as the hourly job
 * stores one. The list needs an organisation to belong to, so a row that is no credential names one: nothing can be sent with it, and the hold refuses any send.
 */
async function applyVatSettings(settings: WooVatSettings): Promise<void> {
  for (const [key, value] of wooVatSettingRows(settings)) await upsertSetting(key, value)
  const tenantId = 'rehearsal-organisation'
  await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'rehearsal-not-a-token', expiresAt: new Date(0), tenantId } })
  const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
  const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('@/lib/connectors/xero/tax-rate-drift-sweeper')
  const fetchedAt = new Date()
  await db.$transaction((tx) => replaceXeroTaxRateList(tx, {
    tenantId,
    fetchedAt,
    rows: settings.xeroTaxRates.map((rate) => ({ taxType: rate.taxType, name: rate.taxType, status: 'ACTIVE' as const, reportTaxType: null, effectiveRate: rate.ratePct.toFixed(6), displayTaxRate: rate.ratePct.toFixed(6), components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } })),
  }))
  await upsertSetting(TAX_RATE_DRIFT_LAST_CHECKED_SETTING, fetchedAt.toISOString())
}

/** The accounting connector to switch on in the throwaway database (a DATABASE SETTING only: nothing is sent, the outbound hold refuses any send). */
async function enableAccounting(connector: string): Promise<void> {
  if (connector !== 'xero') throw new Error(`REHEARSAL_ACCOUNTING=${connector} is not supported`)
  const { INTEGRATION_PLUGIN_SETTING_KEYS } = await import('@/lib/integration-plugin-keys')
  await upsertSetting(INTEGRATION_PLUGIN_SETTING_KEYS.xero, 'true')
  await upsertSetting('xero_sync_enabled', 'true')
}

function emit(payload: unknown): void {
  console.log(`REHEARSAL_DRIVER ${JSON.stringify(payload)}`)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

async function upsertSetting(key: string, value: string): Promise<void> {
  const stored = serializeSettingValue(key, value)
  await db.setting.upsert({ where: { key }, create: { key, value: stored }, update: { value: stored } })
}

async function prepare(): Promise<void> {
  const url = requireEnv('REHEARSAL_STORE_URL')
  const key = requireEnv('REHEARSAL_STORE_KEY')
  const secret = requireEnv('REHEARSAL_STORE_SECRET')
  const statuses = JSON.parse(requireEnv('REHEARSAL_STORE_STATUSES')) as string[]

  // The seeded default warehouse is NOT storefront-synced; the import files orders against the
  // storefront-synced one, so an operator ticks it before the first import. The rehearsal does the same.
  const warehouse = await db.warehouse.findFirstOrThrow({ where: { isDefault: true } })
  await db.warehouse.update({ where: { id: warehouse.id }, data: { syncToStore: true } })

  const recording = loadRecording()
  const products: Record<string, string> = {}
  if (recording) {
    for (const sku of recordedSkus(recording)) {
      const product = await db.product.upsert({ where: { sku }, create: { sku, name: `Recorded ${sku}` }, update: {} })
      products[sku] = product.id
    }
  }
  for (const sku of recording ? [] : Object.values(FIXTURE_SKUS)) {
    const product = await db.product.upsert({ where: { sku }, create: { sku, name: `Rehearsal ${sku}` }, update: {} })
    products[sku] = product.id
  }

  const { applyOpeningStock } = await import('@/lib/domain/inventory/opening-stock')
  const { lockStockLevelRow } = await import('@/lib/cost-layers')
  // A recorded catalogue gets stock on every other SKU (sorted) and a zero stock row on the rest, so some imported orders allocate and some wait, as in a real opening position.
  const openingStock: Record<string, { qty: number; unitCost: number }> = recording ? Object.fromEntries(Object.keys(products).sort().filter((_, index) => index % 2 === 0).map((sku) => [sku, { qty: RECORDED_OPENING_QTY, unitCost: 5 }])) : OPENING_STOCK
  for (const [sku, stock] of Object.entries(openingStock)) {
    await db.$transaction(async (tx) => {
      await lockStockLevelRow(tx, products[sku]!, warehouse.id)
      await applyOpeningStock({ tx, productId: products[sku]!, warehouseId: warehouse.id, qty: stock.qty, unitCostBase: stock.unitCost, note: 'rehearsal opening stock' })
    })
  }
  // The unstocked SKU exists with a zero stock row, as a product that sold out would.
  for (const sku of recording ? Object.keys(products).filter((sku) => !(sku in openingStock)) : [FIXTURE_SKUS.unstocked]) {
    await db.$transaction(async (tx) => { await lockStockLevelRow(tx, products[sku]!, warehouse.id) })
  }

  // WooCommerce tax-rate ids 1 and 2 are mapped; 99 deliberately is not. A recorded store maps only what --tax-map names.
  if (recording && process.env.REHEARSAL_TAX_MAP) await applyTaxMap(JSON.parse(process.env.REHEARSAL_TAX_MAP) as TaxMapEntry[])
  if (!recording) {
  const standard = await db.taxRate.findFirstOrThrow({ where: { name: 'UK Standard Rate (20%)' } })
  const reduced = await db.taxRate.findFirstOrThrow({ where: { name: 'UK Reduced Rate (5%)' } })
  for (const [externalId, name, pct, taxRateId] of [['1', 'VAT', '20', standard.id], ['2', 'Reduced rate VAT', '5', reduced.id]] as const) {
    // Through the one writer that ends an ownership stamp the row no longer earns (lib/tax/storefront-mapping-write.ts).
    await db.$transaction((tx) => upsertStorefrontTaxMapping(tx, { connector: 'woocommerce', externalTaxRateId: externalId }, { externalName: name, externalCountry: 'GB', externalRatePct: pct, externalClass: null, taxRateId }))
  }
  }

  // 1 GBP = 1.25 EUR and 1.30 USD, dated before every fixture order. The USD rate can be left out (a dedicated arm models an installation without it).
  if (recording) {
    // One rate per recorded order, dated an hour before it and equal to the rate the store itself stamped on the order (GBP per unit of the order's currency), so
    // the base-currency comparison measures the import's arithmetic and not a difference between two rate tables.
    const seen = new Set<string>()
    for (const order of recording.orders) {
      if (order.currency === 'GBP') continue
      const gbpPerUnit = Number(String(order.meta_data.find((m) => m.key === '_base_currency_exchange_rate')?.value ?? ''))
      if (!Number.isFinite(gbpPerUnit) || gbpPerUnit <= 0) throw new Error(`a recorded ${order.currency} order carries no usable _base_currency_exchange_rate`)
      const fetchedAt = new Date(Date.parse(`${order.date_created_gmt}Z`) - 3_600_000)
      const key = `${order.currency}@${fetchedAt.toISOString()}`
      if (seen.has(key)) continue
      seen.add(key)
      await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: order.currency, rate: (1 / gbpPerUnit).toFixed(8), fetchedAt, source: 'manual', manualOverride: true } })
    }
  } else {
  await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: '1.25', fetchedAt: new Date('2026-08-01T00:00:00Z'), source: 'manual', manualOverride: true } })
  }
  if (!recording && process.env.REHEARSAL_SEED_USD_RATE !== '0') {
    await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'USD', rate: '1.30', fetchedAt: new Date('2026-08-01T00:00:00Z'), source: 'manual', manualOverride: true } })
  }

  await upsertSetting('wc_url', url)
  await upsertSetting('wc_consumer_key', key)
  await upsertSetting('wc_consumer_secret', secret)
  await upsertSetting('wc_sync_order_statuses', JSON.stringify(statuses))

  if (process.env.REHEARSAL_ACCOUNTING) await enableAccounting(process.env.REHEARSAL_ACCOUNTING)
  if (process.env.REHEARSAL_VAT_SETTINGS) await applyVatSettings(JSON.parse(process.env.REHEARSAL_VAT_SETTINGS) as WooVatSettings)

  emit({ phase: 'prepare', warehouseId: warehouse.id, products, openingStock })
}

async function readStamp(): Promise<{ completed: string | null; cursor: string | null }> {
  const rows = await db.setting.findMany({ where: { key: { in: ['wc_initial_import_completed', 'last_wc_order_sync_at'] } } })
  const get = (k: string) => rows.find((r) => r.key === k)?.value ?? null
  return { completed: get('wc_initial_import_completed'), cursor: get('last_wc_order_sync_at') }
}

async function importPhase(mode: 'rehearsal' | 'real'): Promise<void> {
  const { runInitialImport, getInitialImportProgress } = await import('@/lib/connectors/woocommerce/sync/initial-import')
  const before = await readStamp()
  const progress = {
    status: 'running' as const,
    message: 'Preparing active order import…',
    activeOrdersImported: 0,
    activeOrdersSkipped: 0,
    totalOrders: 0,
    currentPage: 0,
    totalPages: 0,
    errors: [] as string[],
  }
  const result = await runInitialImport(progress, { stampCompletion: mode === 'real' })
  const after = await readStamp()
  const persisted = await getInitialImportProgress()
  emit({
    phase: 'import',
    mode,
    stampBefore: before,
    stampAfter: after,
    outcome: result.outcome,
    stamped: result.stamped,
    statuses: result.statuses,
    unrecordedRefusals: result.unrecordedRefusals,
    progress: result.progress,
    persistedStatus: persisted.status,
  })
}

async function tryStart(): Promise<void> {
  // The button's own entry point. It declines when the stamp is set; otherwise it schedules the pass with
  // next/server's `after`, which needs a request scope this process does not have, so it throws there:
  // either way the answer to "did the pass start" is whether the progress row says running.
  const { startInitialImport, getInitialImportProgress } = await import('@/lib/connectors/woocommerce/sync/initial-import')
  const before = await getInitialImportProgress()
  let threw: string | null = null
  try {
    await startInitialImport()
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error)
  }
  const after = await getInitialImportProgress()
  emit({ phase: 'try-start', progressBefore: before.status, progressAfter: after.status, threw, stamp: await readStamp() })
}

/** Orders the import refused for a reason that leaves a durable retry row: the pending-FX queue, by the application's own predicate. */
async function retryRows(): Promise<void> {
  const { pendingFxQueueWhere } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const rows = await db.shoppingSyncLog.findMany({ where: pendingFxQueueWhere(), select: { externalId: true } })
  emit({ phase: 'retry-rows', externalOrderIds: rows.map((row) => Number(row.externalId)) })
}

async function landStock(): Promise<void> {
  const landing = JSON.parse(requireEnv('REHEARSAL_LANDING')) as Array<{ sku: string; qty: number; unitCost: number }>
  const warehouse = await db.warehouse.findFirstOrThrow({ where: { isDefault: true } })
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  const { allocateBackordersForProducts } = await import('@/lib/fulfillment/backorder-allocator')
  const { sweepUnallocatedProcessingOrders } = await import('@/lib/fulfillment/reallocation-sweep')

  // Orders with a PRODUCT line whose allocation is short of the quantity ordered: the ones waiting for stock.
  const snapshot = async () => {
    const rows = await db.$queryRaw<Array<{ orderNumber: string; status: string }>>`
      select so."externalOrderNumber" as "orderNumber", so.status::text as status
        from sales_orders so
       where exists (
         select 1 from sales_order_lines sol
          where sol."orderId" = so.id and sol."productId" is not null
            and sol.qty > coalesce((select sum(oa.qty) from order_allocations oa where oa."lineId" = sol.id), 0) + 0.0001)
       order by so."externalOrderNumber"`
    return rows
  }

  const beforeLandingRows = await snapshot()
  const statusByOrder = Object.fromEntries(beforeLandingRows.map((r) => [r.orderNumber, r.status]))
  const beforeLanding = beforeLandingRows.map((r) => r.orderNumber)
  const productIds: string[] = []
  for (const item of landing) {
    const product = await db.product.findUniqueOrThrow({ where: { sku: item.sku }, select: { id: true } })
    productIds.push(product.id)
    await db.$transaction(async (tx) => {
      await applyStockAdjustment({ tx, productId: product.id, warehouseId: warehouse.id, qty: item.qty, unitCostBase: item.unitCost, note: 'rehearsal: stock lands after the import' })
    })
  }
  // Stock is on the shelf and NOTHING has been told: this is what a bare stock write does.
  const afterLandingBeforeTrigger = (await snapshot()).map((r) => r.orderNumber)

  // The call the stock-adjustment, purchase-receipt and transfer-receipt actions make after they add stock.
  const backorders = await allocateBackordersForProducts(productIds, { source: 'stock_adjustment', referenceLabel: 'rehearsal' })
  const afterBackorderAllocator = (await snapshot()).map((r) => r.orderNumber)

  // The cron route that catches whatever the event-driven call left behind.
  const sweep = await sweepUnallocatedProcessingOrders({ limit: 500 })
  const afterSweep = (await snapshot()).map((r) => r.orderNumber)

  emit({ phase: 'land-stock', landing, statusByOrder, beforeLanding, afterLandingBeforeTrigger, backorders, afterBackorderAllocator, sweep, afterSweep })
}

async function main(): Promise<void> {
  const phase = process.argv[2]
  try {
    if (phase === 'prepare') await prepare()
    else if (phase === 'import-rehearsal') await importPhase('rehearsal')
    else if (phase === 'import-real') await importPhase('real')
    else if (phase === 'try-start') await tryStart()
    else if (phase === 'retry-rows') await retryRows()
    else if (phase === 'land-stock') await landStock()
    else throw new Error(`unknown phase ${phase ?? '(none)'}`)
  } finally {
    await db.$disconnect()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
