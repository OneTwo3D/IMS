#!/usr/bin/env tsx
/**
 * RECORD A WOOCOMMERCE STORE (npm run record:woo-store): its open orders for the initial-import rehearsal, or chosen past orders for the cart replay.
 *
 * NO SHOP DATA IS CHANGED. Every request is a GET: the orders (by default the open ones, the owner-decided statuses, paged exactly as the initial import pages
 * them, until the first EMPTY page, which is recorded too; with --orders, the past orders a file names, for the cart replay), each product / variation the order lines name and its parent, the coupons those orders used,
 * the tax-rate table, and from the onetwoInventory Helper plugin (1.6.0 or later) the discount rules, the catalogue structure and the
 * customers' role slugs. The one thing the store writes: the helper plugin notes each signed read's one-time number in the shop's options
 * table for a short time, and clears old ones. No webhook is registered, nothing is sent to any other system. Any read that fails or takes
 * longer than a minute, and a list longer than the recorder reads, ends the run with no file; a product or variation answered 404 is
 * recorded as deleted.
 *
 *   npm run record:woo-store -- --env-file <file> --out <recording.json> [--statuses processing,pending,on-hold | --orders <ids.txt>]
 *
 *   --statuses  the statuses whose orders are all recorded (the open ones by default); it takes no past orders into a cart replay unless named
 *   <ids.txt>   for the cart replay: one shop order id per line; all statuses are asked, and every id has to come back
 *
 *   <file>  mode 600, holding WOO_URL=https://... WOO_CONSUMER_KEY=ck_... WOO_CONSUMER_SECRET=cs_... (the READ-ONLY key) and
 *           WOO_WEBHOOK_SECRET=... (signs the helper plugin's reads)
 *   <out>   must be OUTSIDE the repository checkout; written mode 600. Beside it `<out>.order-ids.json` (mode 600) maps the recording's order
 *           numbers to the shop's: it names real orders, so it is private and is never copied with the recording.
 *
 * Personal data is replaced before anything is written (lib/ops/woo-recording.ts, which also refuses to write when a personal value
 * survived). The credentials are never printed; only status codes and counts are.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  fetchWooCatalogueMap,
  fetchWooCustomerRoles,
  fetchWooDiscountRuleRows,
  readWooCoupons,
  type ReferenceRead,
  type WooCatalogueRead,
} from '../lib/connectors/woocommerce/cart-reference.ts'
import type { WcFullOrder } from '../lib/connectors/woocommerce/sync/types.ts'
import {
  type RecordedCatalogueEntry,
  type RecordedTaxRate,
  type WooRecording,
  WOO_RECORDING_SCHEMA,
  assertNoPersonalData,
  closeOrderSkus,
  closedCustomerRoles,
  insideGitWorkTree,
  newRedactionContext,
  recordedCatalogueEntry,
  recordedCoupon,
  redactOrder,
  redactRuleRows,
  redactShopCatalogue,
} from '../lib/ops/woo-recording.ts'

const PER_PAGE = 100
const MAX_PAGES = 200
const MAX_TAX_PAGES = 20
/** For one read of the store, its body included. The helper plugin's reads have a shorter one of their own (cart-reference.ts). */
const READ_DEADLINE_MS = 60_000

type Args = { envFile: string; out: string; statuses: string[]; ordersFile?: string } | { error: string }

export function parseRecordArgs(argv: readonly string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const envFile = get('--env-file')
  const out = get('--out')
  if (!envFile || !out) return { error: '--env-file and --out are required' }
  const ordersFile = get('--orders')
  if (argv.includes('--orders') && (!ordersFile || argv.includes('--statuses'))) return { error: '--orders takes a file of ids and no --statuses' }
  const statuses = (get('--statuses') ?? 'processing,pending,on-hold').split(',').map((s) => s.trim()).filter(Boolean)
  if (statuses.length === 0) return { error: '--statuses is empty' }
  return { envFile: path.resolve(envFile), out: path.resolve(out), statuses, ...(ordersFile && { ordersFile: path.resolve(ordersFile) }) }
}

function readEnvFile(file: string): Record<string, string> {
  const info = statSync(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('the env file must be a regular file readable by its owner only (mode 600)')
  const out: Record<string, string> = {}
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
}

type Page = { status: number; body: unknown; total: number | null; totalPages: number | null; errorCode?: string }

/** The reads of a recording, each a GET. */
export type RecorderSources = {
  get: (route: string, query?: Record<string, string>) => Promise<Page>
  rules: () => Promise<ReferenceRead<unknown[]>>
  catalogueMap: () => Promise<ReferenceRead<WooCatalogueRead>>
  roles: (customerIds: number[]) => Promise<ReferenceRead<Record<string, string[]>>>
}

const PRODUCT_FIELDS = 'sku,type,status,virtual,regular_price,sale_price,date_on_sale_from_gmt,date_on_sale_to_gmt,date_modified_gmt,categories,weight,dimensions,tax_class,shipping_class,attributes,meta_data,customs_commodity_code,customs_country_of_origin,customs_description'

function helperValue<T>(read: ReferenceRead<T>, what: string): T {
  if (read.ok) return read.value
  if (read.code === 'helper_too_old') throw new Error(`the ${what} need the onetwoInventory Helper plugin 1.6.0 or later on the store; nothing was written`)
  throw new Error(`the ${what} could not be read (${read.code}); nothing was written`)
}

const failed = (what: string, status: number) => new Error(`${what}: HTTP ${status}; nothing was written`)

type OrdersRead = { raw: WcFullOrder[]; pages: WooRecording['pages']; statuses: string[] }

/** A list cut short would be recorded as the whole: where the last page asked for still had rows, nothing is written. */
const tooLong = (what: string, lastPage: number) => new Error(`${what}: page ${lastPage}, the last one the recorder asks for, still had rows; nothing was written`)

const pageOf = (page: number, r: Page, returned: number) => ({ page, status: r.status, returned, totalHeader: r.total, totalPagesHeader: r.totalPages, ...(r.errorCode ? { errorCode: r.errorCode } : {}) })

/** The orders of the given statuses, page by page until the first empty one (or the store's refusal of a page past the last). */
async function readByStatus(get: RecorderSources['get'], statuses: string[], report: (line: string) => void): Promise<OrdersRead> {
  const raw: WcFullOrder[] = []
  const pages: WooRecording['pages'] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const r = await get('orders', { status: statuses.join(','), per_page: String(PER_PAGE), page: String(page) })
    const pastEnd = page > 1 && r.status === 400 && r.errorCode === 'rest_post_invalid_page_number'
    if (!pastEnd && (r.status !== 200 || !Array.isArray(r.body))) throw failed(`orders page ${page}`, r.status)
    const orders = pastEnd ? [] : (r.body as WcFullOrder[])
    pages.push(pageOf(page, r, orders.length))
    report(`orders page ${page}: HTTP ${r.status}, ${orders.length} order(s)`)
    if (orders.length === 0) return { raw, pages, statuses }
    raw.push(...orders)
  }
  throw tooLong('orders', MAX_PAGES)
}

/** The orders with the given ids, whatever their status, in the order asked. Every one has to come back. */
async function readByIds(get: RecorderSources['get'], asked: number[], report: (line: string) => void): Promise<OrdersRead> {
  const ids = [...new Set(asked)]
  const byId = new Map<number, WcFullOrder>()
  const pages: WooRecording['pages'] = []
  for (let start = 0; start < ids.length; start += PER_PAGE) {
    const page = start / PER_PAGE + 1
    const r = await get('orders', { include: ids.slice(start, start + PER_PAGE).join(','), status: 'any', per_page: String(PER_PAGE), page: '1' })
    if (r.status !== 200 || !Array.isArray(r.body)) throw failed(`orders batch ${page}`, r.status)
    for (const order of r.body as WcFullOrder[]) byId.set(order.id, order)
    pages.push(pageOf(page, r, r.body.length))
    report(`orders batch ${page}: HTTP ${r.status}, ${r.body.length} order(s)`)
  }
  const missing = ids.filter((id) => !byId.has(id))
  if (missing.length > 0) throw new Error(`order(s) ${missing.join(', ')} were asked for and did not come back; nothing was written`)
  return { raw: ids.map((id) => byId.get(id)!), pages, statuses: ['any'] }
}

/**
 * Reads the store and returns the redacted recording, its checked text and the map from its order numbers to the shop's. Throws, with nothing to
 * write, where a read of the shop fails.
 */
export async function buildRecording(sources: RecorderSources, selection: string[] | { orderIds: number[] }, report: (line: string) => void): Promise<{ recording: WooRecording; serialised: string; idMap: Record<string, number> }> {
  const { get } = sources
  const { raw, pages, statuses } = Array.isArray(selection) ? await readByStatus(get, selection, report) : await readByIds(get, selection.orderIds, report)

  const ctx = newRedactionContext()
  // The rules first: a cart label is how a virtual coupon line of an order is named.
  const rules = redactRuleRows(ctx, helperValue(await sources.rules(), 'discount rules'))
  const catalogueMap = redactShopCatalogue(ctx, helperValue(await sources.catalogueMap(), 'catalogue structure'))
  const orders = raw.map((order, index) => redactOrder(ctx, order, index))
  const idMap = Object.fromEntries(orders.map((order, index) => [String(order.id), raw[index]!.id]))

  const catalogue: RecordedCatalogueEntry[] = []
  const parents: RecordedCatalogueEntry[] = []
  const deletedProducts: string[] = []
  const seen = new Set<string>()
  const read = async (into: RecordedCatalogueEntry[], productId: number, variationId: number) => {
    const key = `${productId}/${variationId}`
    if (!productId || seen.has(key)) return
    seen.add(key)
    const r = await get(variationId ? `products/${productId}/variations/${variationId}` : `products/${productId}`, { _fields: PRODUCT_FIELDS })
    const what = variationId ? 'variation' : 'product'
    report(`${what}: HTTP ${r.status}`)
    if (r.status === 404) deletedProducts.push(String(variationId || productId))
    else if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw failed(what, r.status)
    else into.push(recordedCatalogueEntry(ctx, { productId, variationId }, r.body))
  }
  const lines = raw.flatMap((order) => order.line_items)
  for (const line of lines) await read(catalogue, line.product_id, line.variation_id)
  for (const line of lines) if (line.variation_id) await read(parents, line.product_id, 0)

  // Every coupon the orders used, a rule's virtual coupon left out. A code the shop has no coupon for is not listed; one it cannot answer for is
  // listed with an empty row, which a replay refuses.
  const coupons: NonNullable<WooRecording['shop']>['coupons'] = []
  const port = { get: async (route: string, query: Readonly<Record<string, string>>) => {
    const r = await get(route, { ...query })
    return r.status === 200 ? { ok: true as const, status: r.status, total: null, totalPages: null, body: r.body } : { ok: false as const }
  } }
  for (const code of ctx.askedCodes.values()) {
    const answer = await readWooCoupons(port, [code])
    if (!answer.ok && !answer.reason.startsWith('unreadable')) throw new Error('the coupons could not be read; nothing was written')
    if (!answer.ok) coupons.push(recordedCoupon(ctx, code, {}))
    else if (answer.value[0] !== null) coupons.push(recordedCoupon(ctx, code, answer.value[0]))
  }
  report(`coupons: ${coupons.length}`)

  const customerRoles: Record<string, string[]> = {}
  if (ctx.customerIds.size > 0) {
    const roles = helperValue(await sources.roles([...ctx.customerIds.keys()]), 'customer roles')
    for (const [original, placeholder] of ctx.customerIds) {
      const slugs = roles[String(original)]
      if (slugs) customerRoles[String(placeholder)] = closedCustomerRoles(ctx, slugs)
    }
  }

  const taxRates: RecordedTaxRate[] = []
  let limitedTaxRates = 0
  const limited = (t: Record<string, unknown>) => [t.postcode, t.city, t.postcodes, t.cities].some((value) => (Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value !== ''))
  for (let page = 1; ; page += 1) {
    const r = await get('taxes', { per_page: '100', page: String(page) })
    report(`taxes page ${page}: HTTP ${r.status}`)
    if (r.status !== 200 || !Array.isArray(r.body)) throw failed(`taxes page ${page}`, r.status)
    if (r.body.length === 0) break
    if (page === MAX_TAX_PAGES) throw tooLong('taxes', MAX_TAX_PAGES)
    for (const t of r.body as Array<Record<string, unknown>>) if (limited(t)) limitedTaxRates += 1
    else taxRates.push({ id: Number(t.id), country: String(t.country ?? ''), state: String(t.state ?? ''), rate: String(t.rate ?? ''), name: String(t.name ?? ''), class: String(t.class ?? ''), compound: t.compound === true, shipping: t.shipping === true, priority: Number(t.priority ?? 1) })
  }

  const skus = [...catalogue, ...parents, ...catalogueMap.products].flatMap((entry) => entry.sku || [])
  closeOrderSkus(ctx, orders, new Set(skus))

  const recording: WooRecording = { droppedMetaEntries: ctx.droppedMeta, schemaVersion: WOO_RECORDING_SCHEMA, recordedAt: new Date().toISOString(), method: 'GET-only', statuses, perPage: PER_PAGE, pages, orders, catalogue, taxRates, limitedTaxRates, shop: { catalogueMap, rules, coupons, customerRoles, parents, deletedProducts } }
  const serialised = `${JSON.stringify(recording, null, 2)}\n`
  assertNoPersonalData(ctx, serialised)
  return { recording, serialised, idMap }
}

const IN_WORK_TREE = 'refusing: --out is inside a git work tree; a recording must stay outside every checkout'

/** Writes the recording and, beside it, the private map to the shop's order numbers: owner only, never inside a git work tree, never over a file. */
export function writeRecording(out: string, serialised: string, idMap: Record<string, number>): void {
  if (insideGitWorkTree(path.dirname(out))) throw new Error(IN_WORK_TREE)
  const idFile = `${out}.order-ids.json`
  for (const file of [out, idFile]) if (existsSync(file)) throw new Error(`${file} exists already; nothing was written`)
  writeFileSync(out, serialised, { mode: 0o600, flag: 'wx' })
  writeFileSync(idFile, `${JSON.stringify(idMap, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
}

function readOrderIds(file: string): number[] {
  const lines = readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length === 0 || lines.some((line) => !/^[1-9]\d{0,14}$/.test(line))) throw new Error('--orders needs a file with one order id per line')
  return lines.map(Number)
}

/** The request function of the wc/v3 reads: GET, one fixed path prefix, status code and counts reported, never the credentials. */
export function woocommerceGet(base: string, authorization: string, deadlineMs: number = READ_DEADLINE_MS): RecorderSources['get'] {
  return async (route, query = {}) => {
    const url = new URL(`${base}/wp-json/wc/v3/${route}`)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    const res = await fetch(url, { method: 'GET', headers: { authorization, 'user-agent': 'ims-rehearsal-readonly-recorder' }, signal: AbortSignal.timeout(deadlineMs) })
    const text = await res.text()
    let body: unknown = null
    try { body = JSON.parse(text) } catch { body = null }
    const num = (h: string): number | null => { const v = res.headers.get(h); return v === null ? null : Number(v) }
    const errorCode = body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : undefined
    return { status: res.status, body: res.ok ? body : null, total: num('x-wp-total'), totalPages: num('x-wp-totalpages'), errorCode }
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseRecordArgs(argv)
  if ('error' in args) {
    console.error(args.error)
    return 2
  }
  if (insideGitWorkTree(path.dirname(args.out))) {
    console.error(IN_WORK_TREE)
    return 2
  }
  const env = readEnvFile(args.envFile)
  const base = env.WOO_URL?.replace(/\/+$/, '')
  if (!base?.startsWith('https://') || !env.WOO_CONSUMER_KEY || !env.WOO_CONSUMER_SECRET || !env.WOO_WEBHOOK_SECRET) {
    console.error('the env file needs WOO_URL (https), WOO_CONSUMER_KEY, WOO_CONSUMER_SECRET and WOO_WEBHOOK_SECRET')
    return 2
  }
  const authorization = `Basic ${Buffer.from(`${env.WOO_CONSUMER_KEY}:${env.WOO_CONSUMER_SECRET}`).toString('base64')}`
  const helper = { settings: { url: base, secret: env.WOO_WEBHOOK_SECRET } }

  const get = woocommerceGet(base, authorization)

  const { recording, serialised, idMap } = await buildRecording({
    get,
    rules: () => fetchWooDiscountRuleRows(helper),
    catalogueMap: () => fetchWooCatalogueMap(helper),
    roles: (ids) => fetchWooCustomerRoles(ids, helper),
  }, args.ordersFile ? { orderIds: readOrderIds(args.ordersFile) } : args.statuses, (line) => console.error(line))
  writeRecording(args.out, serialised, idMap)
  console.error(`recorded ${recording.orders.length} order(s), ${recording.catalogue.length} catalogue entr(ies), ${recording.taxRates.length} tax rate(s) to ${args.out}`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      console.error(`record-woo-store failed: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    },
  )
}
