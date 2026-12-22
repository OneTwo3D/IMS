#!/usr/bin/env tsx
/**
 * RECORD A WOOCOMMERCE STORE FOR THE INITIAL-IMPORT REHEARSAL (npm run record:woo-store).
 *
 * READ-ONLY. The only HTTP method this script contains is GET: open orders (the owner-decided statuses, paged exactly as the initial
 * import pages them, until the first EMPTY page, which is recorded too), each product / variation the order lines name, and the tax-rate
 * table. Nothing is written to the store, no webhook is registered, nothing is sent to any other system.
 *
 *   npm run record:woo-store -- --env-file <file> --out <recording.json> [--statuses processing,pending,on-hold]
 *
 *   <file>  mode 600, holding WOO_URL=https://... WOO_CONSUMER_KEY=ck_... WOO_CONSUMER_SECRET=cs_... (the READ-ONLY key)
 *   <out>   must be OUTSIDE the repository checkout; written mode 600
 *
 * Personal data is replaced before anything is written (lib/ops/woo-recording.ts, which also refuses to write when a personal value
 * survived). The credentials are never printed; only status codes and counts are.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type { WcFullOrder } from '../lib/connectors/woocommerce/sync/types.ts'
import {
  type RecordedCatalogueEntry,
  type RecordedTaxRate,
  type WooRecording,
  assertNoPersonalData,
  newRedactionContext,
  redactOrder,
  redactSku,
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

type Page<T> = { status: number; body: T | null; total: number | null; totalPages: number | null; errorCode?: string }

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
  if (!base?.startsWith('https://') || !env.WOO_CONSUMER_KEY || !env.WOO_CONSUMER_SECRET) {
    console.error('the env file needs WOO_URL (https), WOO_CONSUMER_KEY and WOO_CONSUMER_SECRET')
    return 2
  }
  const authorization = `Basic ${Buffer.from(`${env.WOO_CONSUMER_KEY}:${env.WOO_CONSUMER_SECRET}`).toString('base64')}`

  // The ONLY request function: GET, one fixed path prefix, status code and counts reported, never the credentials.
  async function get<T>(route: string, query: Record<string, string> = {}): Promise<Page<T>> {
    const url = new URL(`${base}/wp-json/wc/v3/${route}`)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    const res = await fetch(url, { method: 'GET', headers: { authorization, 'user-agent': 'ims-rehearsal-readonly-recorder' } })
    const text = await res.text()
    let body: unknown = null
    try { body = JSON.parse(text) } catch { body = null }
    const num = (h: string): number | null => { const v = res.headers.get(h); return v === null ? null : Number(v) }
    const errorCode = body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : undefined
    return { status: res.status, body: (res.ok ? body : null) as T | null, total: num('x-wp-total'), totalPages: num('x-wp-totalpages'), errorCode }
  }

  const raw: WcFullOrder[] = []
  const pages: WooRecording['pages'] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const r = await get<WcFullOrder[]>('orders', { status: args.statuses.join(','), per_page: String(PER_PAGE), page: String(page) })
    const returned = Array.isArray(r.body) ? r.body.length : 0
    pages.push({ page, status: r.status, returned, totalHeader: r.total, totalPagesHeader: r.totalPages, ...(r.errorCode ? { errorCode: r.errorCode } : {}) })
    console.error(`orders page ${page}: HTTP ${r.status}, ${returned} order(s)`)
    if (r.status !== 200) break
    if (returned === 0) break
    raw.push(...(r.body as WcFullOrder[]))
  }

  const ctx = newRedactionContext()
  const catalogue: RecordedCatalogueEntry[] = []
  const seen = new Set<string>()
  for (const order of raw) {
    for (const line of order.line_items) {
      const key = `${line.product_id}/${line.variation_id}`
      if (!line.product_id || seen.has(key)) continue
      seen.add(key)
      const route = line.variation_id ? `products/${line.product_id}/variations/${line.variation_id}` : `products/${line.product_id}`
      const r = await get<{ sku?: string; type?: string; status?: string; manage_stock?: boolean | string; stock_quantity?: number | null }>(route)
      console.error(`${line.variation_id ? 'variation' : 'product'}: HTTP ${r.status}`)
      if (r.body) catalogue.push({ productId: line.product_id, variationId: line.variation_id, sku: redactSku(ctx, String(r.body.sku ?? '')), type: String(r.body.type ?? (line.variation_id ? 'variation' : 'simple')), status: String(r.body.status ?? ''), manageStock: r.body.manage_stock === true, stockQuantity: r.body.stock_quantity ?? null })
    }
  }

  const taxRates: RecordedTaxRate[] = []
  for (let page = 1; page <= 20; page += 1) {
    const r = await get<Array<Record<string, unknown>>>('taxes', { per_page: '100', page: String(page) })
    console.error(`taxes page ${page}: HTTP ${r.status}`)
    if (!Array.isArray(r.body) || r.body.length === 0) break
    for (const t of r.body) taxRates.push({ id: Number(t.id), country: String(t.country ?? ''), state: String(t.state ?? ''), rate: String(t.rate ?? ''), name: String(t.name ?? ''), class: String(t.class ?? ''), compound: t.compound === true, shipping: t.shipping === true, priority: Number(t.priority ?? 1) })
  }

  const orders = raw.map((order, index) => redactOrder(ctx, order, index))
  const recording: WooRecording = { schemaVersion: 1, recordedAt: new Date().toISOString(), method: 'GET-only', statuses: args.statuses, perPage: PER_PAGE, pages, orders, catalogue, taxRates }
  const serialised = `${JSON.stringify(recording, null, 2)}\n`
  assertNoPersonalData(ctx, serialised)
  writeFileSync(args.out, serialised, { mode: 0o600, flag: 'wx' })
  console.error(`recorded ${orders.length} order(s), ${catalogue.length} catalogue entr(ies), ${taxRates.length} tax rate(s) to ${args.out}`)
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
