import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { db } from '@/lib/db'
import { PRODUCT_IMPORT_LOCK_KEY } from '@/lib/db/advisory-locks'
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { signedProductMasterTransport } from '@/lib/connectors/woocommerce/product-master-read'
import { applyProductMasterImport, APPLY_LISTS, ImportRefused, type ApplyOptions, type ImportReport } from '@/lib/domain/product-master/import/apply'
import { PLAN_LISTS, planProductMasterImport, type Finding, type ImportPlan } from '@/lib/domain/product-master/import/plan'
import { productMasterReadPort, type ProductMasterReadPort } from '@/lib/domain/product-master/import/read'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { getMaintenanceModeState } from '@/lib/maintenance-mode'

/**
 * `npm run product-master:import -- [--plan] [--product <sku>] [--report <file>]`
 * `npm run product-master:import -- --apply [--limit <n>] [--product <sku> ...] [--confirm-overwrite <group> ...] [--report <file>]`
 *
 * The import of product master data from WooCommerce (docs/product-master.md). Without --apply it writes nothing to the database. It only reads the shop. Refused while the product editor is
 * off, in maintenance mode, or while another run is going. The screen gets counts and the first few lines of each list; --report writes every line to a file.
 * Exit codes: 0 done, 3 usage or refused, 4 something was busy (run again), 5 something was not imported, or the run failed.
 */

const USAGE = 'Usage: npm run product-master:import -- [--plan] [--report <file>]\n'
  + '       npm run product-master:import -- --apply [--limit <n>] [--product <sku> ...] [--confirm-overwrite <group> ...] [--report <file>]'
const SHOWN = 5

type Arguments = { apply: boolean; limit?: number; onlySkus: string[]; confirmOnceIms: string[]; report?: string }

function parseArguments(argv: readonly string[]): Arguments | null {
  const result: Arguments = { apply: false, onlySkus: [], confirmOnceIms: [] }
  let planned = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--plan') { planned = true; continue }
    if (arg === '--apply') { result.apply = true; continue }
    const value = argv[i + 1]
    if (value === undefined || value === '' || value.startsWith('--')) return null
    i += 1
    if (arg === '--product') result.onlySkus.push(value)
    else if (arg === '--confirm-overwrite') result.confirmOnceIms.push(value)
    else if (arg === '--report' && result.report === undefined) result.report = value
    else if (arg === '--limit' && result.limit === undefined && /^[1-9]\d{0,6}$/.test(value)) result.limit = Number(value)
    else return null
  }
  // --limit, --product and the confirmation say what is written, so they belong to --apply.
  if (planned && result.apply) return null
  if (!result.apply && (result.limit !== undefined || result.onlySkus.length > 0 || result.confirmOnceIms.length > 0)) return null
  return result
}

export type ImportCliOptions = {
  argv?: readonly string[]
  stdout?: Pick<Console, 'log'>
  stderr?: Pick<Console, 'error'>
  /** Test seams. Absent: the connected shop, its host name, the real lock, switches and pictures. */
  port?: () => ProductMasterReadPort
  shopHosts?: () => Promise<string[]>
  lock?: typeof acquirePinnedAdvisoryLockOrNull
  enabled?: () => Promise<boolean>
  maintenance?: () => Promise<{ enabled: boolean }>
  ingest?: ApplyOptions['ingest']
  disconnect?: () => Promise<void>
}

async function connectedShopHosts(): Promise<string[]> {
  const row = await db.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } })
  try {
    return row?.value ? [new URL(row.value).hostname] : []
  } catch {
    return []
  }
}

function printLists(stdout: Pick<Console, 'log'>, lists: Readonly<Record<string, string>>, found: Readonly<Record<string, Finding[]>>) {
  for (const [list, meaning] of Object.entries(lists)) {
    const lines = found[list] ?? []
    if (lines.length === 0) continue
    stdout.log(`${list}: ${lines.length} (${meaning})`)
    for (const line of lines.slice(0, SHOWN)) stdout.log(`  ${line.subject}: ${line.detail}`)
    if (lines.length > SHOWN) stdout.log(`  and ${lines.length - SHOWN} more`)
  }
}

function printPlan(stdout: Pick<Console, 'log'>, plan: ImportPlan) {
  if (!plan.complete) {
    stdout.log('THE PLAN IS INCOMPLETE and cannot be applied:')
    for (const why of plan.incomplete.slice(0, SHOWN)) stdout.log(`  ${why}`)
    if (plan.incomplete.length > SHOWN) stdout.log(`  and ${plan.incomplete.length - SHOWN} more`)
  }
  stdout.log(`products ${plan.products}, variants ${plan.variants}, copies ${Object.entries(plan.copies).map(([locale, count]) => `${locale} ${count}`).join(' ')}`)
  stdout.log(`pictures ${plan.media}, brands ${plan.brands}, tags ${plan.tags}, categories ${plan.categories}, attributes ${plan.attributes}, values ${plan.values}`)
  stdout.log(`orphans: ${plan.orphans.length}`)
  for (const orphan of plan.orphans.slice(0, SHOWN)) stdout.log(`  ${orphan.sku ?? '(no SKU)'} (${orphan.name}): ${orphan.why}`)
  stdout.log(`missing languages: ${plan.missingLocales.length} product(s)`)
  for (const missing of plan.missingLocales.slice(0, SHOWN)) stdout.log(`  ${missing.sku} (${missing.name}): ${missing.locales.join(', ')}`)
  if (plan.imsGroups.length > 0) stdout.log(`The IMS is the master of (never written): ${plan.imsGroups.join(', ')}`)
  if (plan.confirmationNeeded.length > 0) stdout.log(`Once mastered by the IMS, written only with --confirm-overwrite <group>: ${plan.confirmationNeeded.join(', ')}`)
  printLists(stdout, PLAN_LISTS, plan.findings)
}

export async function runImportCli(options: ImportCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const args = parseArguments(options.argv ?? process.argv.slice(2))
  if (!args) {
    stderr.error(USAGE)
    return 3
  }
  let lock: Awaited<ReturnType<typeof acquirePinnedAdvisoryLockOrNull>> = null
  try {
    // Before anything is asked of the shop.
    if ((await (options.maintenance ?? getMaintenanceModeState)()).enabled) {
      stderr.error('Refused: the system is in maintenance mode.')
      return 3
    }
    if (!(await (options.enabled ?? isProductEditorEnabled)())) {
      stderr.error('Refused: product_editor_enabled is off.')
      return 3
    }
    lock = await (options.lock ?? acquirePinnedAdvisoryLockOrNull)(PRODUCT_IMPORT_LOCK_KEY)
    if (!lock) {
      stderr.error('Refused: another import of product master data is running.')
      return 3
    }
    const port = (options.port ?? (() => productMasterReadPort(signedProductMasterTransport())))()
    const shopHosts = await (options.shopHosts ?? connectedShopHosts)()
    const report = async (content: ImportPlan | ImportReport) => {
      if (args.report === undefined) return
      await writeFile(args.report, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 })
      stdout.log(`The full lists are in ${args.report}`)
    }

    if (!args.apply) {
      const plan = await planProductMasterImport(port, { shopHosts })
      printPlan(stdout, plan)
      await report(plan)
      stdout.log('Nothing was written.')
      return plan.complete ? 0 : 5
    }

    let done: ImportReport
    try {
      done = await applyProductMasterImport(port, {
        shopHosts, limit: args.limit, ...(args.onlySkus.length > 0 && { onlySkus: args.onlySkus }), confirmOnceIms: args.confirmOnceIms,
        ...(options.ingest && { ingest: options.ingest }),
      })
    } catch (error) {
      if (!(error instanceof ImportRefused)) throw error
      printPlan(stdout, error.plan)
      await report(error.plan)
      stderr.error(`Refused, nothing was written: ${error.message}`)
      return 3
    }
    printPlan(stdout, done)
    stdout.log(`products handled ${done.applied}; writes ${done.written}, already there ${done.unchanged}, first publications ${done.published}, links of removed terms ${done.linksRemoved}`)
    printLists(stdout, APPLY_LISTS, done.run)
    await report(done)
    if (done.run.failed.length > 0) return 5
    return done.run.busy.length > 0 ? 4 : 0
  } catch (error) {
    // Never print the error: it can carry a signed address or connection details. The class is enough to act on.
    stderr.error(`The import failed${error instanceof Error && error.name ? ` (${error.name})` : ''}.`)
    return 5
  } finally {
    await lock?.release()
    if (options.disconnect) await options.disconnect()
    else await db.$disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runImportCli().then((code) => process.exit(code), () => process.exit(5))
}
