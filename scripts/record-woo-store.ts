#!/usr/bin/env tsx
/**
 * RECORD A WOOCOMMERCE STORE FOR THE INITIAL-IMPORT REHEARSAL (npm run record:woo-store).
 *
 * READ-ONLY. Every request is a GET: open orders (the owner-decided statuses, paged exactly as the initial import pages them, until the
 * first EMPTY page, which is recorded too), each product / variation the order lines name and its parent, the coupons those orders used,
 * the tax-rate table, and from the onetwoInventory Helper plugin (1.6.0 or later) the discount rules, the catalogue structure and the
 * customers' role slugs. Nothing is written to the store, no webhook is registered, nothing is sent to any other system. A read of the
 * shop part that fails ends the run with no file.
 *
 *   npm run record:woo-store -- --env-file <file> --out <recording.json> [--statuses processing,pending,on-hold]
 *
 *   <file>  mode 600, holding WOO_URL=https://... WOO_CONSUMER_KEY=ck_... WOO_CONSUMER_SECRET=cs_... (the READ-ONLY key) and
 *           WOO_WEBHOOK_SECRET=... (signs the helper plugin's reads)
 *   <out>   must be OUTSIDE the repository checkout; written mode 600
 *
 * Personal data is replaced before anything is written (lib/ops/woo-recording.ts, which also refuses to write when a personal value
 * survived). The credentials are never printed; only status codes and counts are.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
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
import { normaliseWcCouponCode } from '../lib/connectors/woocommerce/sync/coupon-classification.ts'
import type { WcFullOrder } from '../lib/connectors/woocommerce/sync/types.ts'
import {
  type RecordedCatalogueEntry,
  type RecordedTaxRate,
  type WooRecording,
  WOO_RECORDING_SCHEMA,
  assertNoPersonalData,
  closedCustomerRoles,
  newRedactionContext,
  recordedCatalogueEntry,
  recordedCoupon,
  redactOrder,
  redactRuleRows,
  redactShopCatalogue,
} from '../lib/ops/woo-recording.ts'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const PER_PAGE = 100
const MAX_PAGES = 200

type Args = { envFile: string; out: string; statuses: string[] } | { error: string }

export function parseRecordArgs(argv: readonly string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const envFile = get('--env-file')
  const out = get('--out')
  if (!envFile || !out) return { error: '--env-file and --out are required' }
  const statuses = (get('--statuses') ?? 'processing,pending,on-hold').split(',').map((s) => s.trim()).filter(Boolean)
  if (statuses.length === 0) return { error: '--statuses is empty' }
  return { envFile: path.resolve(envFile), out: path.resolve(out), statuses }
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

const PRODUCT_FIELDS = 'sku,type,status,manage_stock,stock_quantity,regular_price,sale_price,date_on_sale_from_gmt,date_on_sale_to_gmt,date_modified_gmt,categories,weight,dimensions,tax_class,shipping_class,attributes,meta_data,customs_commodity_code,customs_country_of_origin,customs_description'

function helperValue<T>(read: ReferenceRead<T>, what: string): T {
  if (read.ok) return read.value
  if (read.code === 'helper_too_old') throw new Error(`the ${what} need the onetwoInventory Helper plugin 1.6.0 or later on the store; nothing was written`)
  throw new Error(`the ${what} could not be read (${read.code}); nothing was written`)
}

/** Reads the store and returns the redacted recording and its checked text. Throws, with nothing to write, where a read of the shop fails. */
export async function buildRecording(sources: RecorderSources, statuses: string[], report: (line: string) => void): Promise<{ recording: WooRecording; serialised: string }> {
  const { get } = sources
  const raw: WcFullOrder[] = []
  const pages: WooRecording['pages'] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const r = await get('orders', { status: statuses.join(','), per_page: String(PER_PAGE), page: String(page) })
    const orders = Array.isArray(r.body) ? (r.body as WcFullOrder[]) : []
    pages.push({ page, status: r.status, returned: orders.length, totalHeader: r.total, totalPagesHeader: r.totalPages, ...(r.errorCode ? { errorCode: r.errorCode } : {}) })
    report(`orders page ${page}: HTTP ${r.status}, ${orders.length} order(s)`)
    if (r.status !== 200 || orders.length === 0) break
    raw.push(...orders)
  }

  const ctx = newRedactionContext()
  // The rules first: a cart label is how a virtual coupon line of an order is named.
  const rules = redactRuleRows(ctx, helperValue(await sources.rules(), 'discount rules'))
  const catalogueMap = redactShopCatalogue(ctx, helperValue(await sources.catalogueMap(), 'catalogue structure'))
  const orders = raw.map((order, index) => redactOrder(ctx, order, index))

  const catalogue: RecordedCatalogueEntry[] = []
  const parents: RecordedCatalogueEntry[] = []
  const seen = new Set<string>()
  const read = async (into: RecordedCatalogueEntry[], productId: number, variationId: number) => {
    const key = `${productId}/${variationId}`
    if (!productId || seen.has(key)) return
    seen.add(key)
    const r = await get(variationId ? `products/${productId}/variations/${variationId}` : `products/${productId}`, { _fields: PRODUCT_FIELDS })
    report(`${variationId ? 'variation' : 'product'}: HTTP ${r.status}`)
    if (r.body) into.push(recordedCatalogueEntry(ctx, { productId, variationId }, r.body))
  }
  const lines = raw.flatMap((order) => order.line_items)
  for (const line of lines) await read(catalogue, line.product_id, line.variation_id)
  for (const line of lines) if (line.variation_id) await read(parents, line.product_id, 0)

  // Every code of the orders that is no rule's label. A code the shop has no coupon for is not listed; one it cannot answer for is
  // listed with an empty row, which a replay refuses.
  const labels = new Set([...ctx.codePlaceholders].filter(([, placeholder]) => placeholder.startsWith('rule-label-')).map(([original]) => original))
  const codes = [...new Map(raw.flatMap((order) => order.coupon_lines ?? []).map((line) => [normaliseWcCouponCode(String((line as { code?: unknown }).code ?? '')), String((line as { code?: unknown }).code ?? '')])).entries()]
    .filter(([original]) => original !== '' && !labels.has(original))
  const coupons: NonNullable<WooRecording['shop']>['coupons'] = []
  const port = { get: async (route: string, query: Readonly<Record<string, string>>) => {
    const r = await get(route, { ...query })
    return r.status === 200 ? { ok: true as const, status: r.status, total: null, totalPages: null, body: r.body } : { ok: false as const }
  } }
  for (const [, code] of codes) {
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
      if (slugs) customerRoles[String(placeholder)] = closedCustomerRoles(slugs)
    }
  }

  const taxRates: RecordedTaxRate[] = []
  for (let page = 1; page <= 20; page += 1) {
    const r = await get('taxes', { per_page: '100', page: String(page) })
    report(`taxes page ${page}: HTTP ${r.status}`)
    if (!Array.isArray(r.body) || r.body.length === 0) break
    for (const t of r.body as Array<Record<string, unknown>>) taxRates.push({ id: Number(t.id), country: String(t.country ?? ''), state: String(t.state ?? ''), rate: String(t.rate ?? ''), name: String(t.name ?? ''), class: String(t.class ?? ''), compound: t.compound === true, shipping: t.shipping === true, priority: Number(t.priority ?? 1) })
  }

  const recording: WooRecording = { schemaVersion: WOO_RECORDING_SCHEMA, recordedAt: new Date().toISOString(), method: 'GET-only', statuses, perPage: PER_PAGE, pages, orders, catalogue, taxRates, shop: { catalogueMap, rules, coupons, customerRoles, parents } }
  const serialised = `${JSON.stringify(recording, null, 2)}\n`
  assertNoPersonalData(ctx, serialised)
  return { recording, serialised }
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseRecordArgs(argv)
  if ('error' in args) {
    console.error(args.error)
    return 2
  }
  const rel = path.relative(REPO_ROOT, args.out)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    console.error('refusing: --out is inside the repository checkout; a recording must stay outside it')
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

  // The request function of the wc/v3 reads: GET, one fixed path prefix, status code and counts reported, never the credentials.
  async function get(route: string, query: Record<string, string> = {}): Promise<Page> {
    const url = new URL(`${base}/wp-json/wc/v3/${route}`)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    const res = await fetch(url, { method: 'GET', headers: { authorization, 'user-agent': 'ims-rehearsal-readonly-recorder' } })
    const text = await res.text()
    let body: unknown = null
    try { body = JSON.parse(text) } catch { body = null }
    const num = (h: string): number | null => { const v = res.headers.get(h); return v === null ? null : Number(v) }
    const errorCode = body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : undefined
    return { status: res.status, body: res.ok ? body : null, total: num('x-wp-total'), totalPages: num('x-wp-totalpages'), errorCode }
  }

  const { recording, serialised } = await buildRecording({
    get,
    rules: () => fetchWooDiscountRuleRows(helper),
    catalogueMap: () => fetchWooCatalogueMap(helper),
    roles: (ids) => fetchWooCustomerRoles(ids, helper),
  }, args.statuses, (line) => console.error(line))
  writeFileSync(args.out, serialised, { mode: 0o600, flag: 'wx' })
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
