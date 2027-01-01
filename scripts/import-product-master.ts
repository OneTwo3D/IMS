import { randomUUID } from 'node:crypto'
import { chmod, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { db } from '@/lib/db'
import { PRODUCT_IMPORT_LOCK_KEY } from '@/lib/db/advisory-locks'
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { signedProductMasterTransport } from '@/lib/connectors/woocommerce/product-master-read'
import { applyProductMasterImport, APPLY_LISTS, ImportRefused, type ApplyOptions, type ImportReport } from '@/lib/domain/product-master/import/apply'
import { PLAN_LISTS, planProductMasterImport, withoutQueries, withWww, type Finding, type ImportPlan } from '@/lib/domain/product-master/import/plan'
import { productMasterReadPort, type ProductMasterReadPort } from '@/lib/domain/product-master/import/read'
import { getProductImportPictureHostSetting, isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { getMaintenanceModeState } from '@/lib/maintenance-mode'

/**
 * `npm run product-master:import -- [--plan] [--report <file>]`
 * `npm run product-master:import -- --apply [--limit <n>] [--product <sku> ...] [--confirm-overwrite <group> ...] [--confirm-withdrawals <n>] [--report <file>]`
 *
 * The import of product master data from WooCommerce (docs/product-master.md). Without --apply it writes nothing to the database. It only reads the shop. Refused while the product editor is
 * off, in maintenance mode, or while another run is going. The screen gets counts and the first few lines of each list; --report writes every line to a file, which is tried before anything
 * is done and, with --apply, written as the run goes: beside it first and then renamed over it, so that the file there is always a whole report.
 * Exit codes: 0 done (with --plan: the plan is whole), 3 usage or refused (an incomplete read refuses --apply), 4 something was busy (run again), 5 something failed, the run was stopped or
 * the plan of --plan is incomplete, 6 done, but something was left out that stays out until a person puts it right. With more than one: 5, then 4, then 6.
 */

const USAGE = 'Usage: npm run product-master:import -- [--plan] [--report <file>]\n'
  + '       npm run product-master:import -- --apply [--limit <n>] [--product <sku> ...] [--confirm-overwrite <group> ...] [--confirm-withdrawals <n>] [--report <file>]'
const SHOWN = 5

type Arguments = { apply: boolean; limit?: number; onlySkus: string[]; confirmOnceIms: string[]; confirmWithdrawals?: number; report?: string }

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
    else if (arg === '--confirm-withdrawals' && result.confirmWithdrawals === undefined && /^[1-9]\d{0,6}$/.test(value)) result.confirmWithdrawals = Number(value)
    else if (arg === '--limit' && result.limit === undefined && /^[1-9]\d{0,6}$/.test(value)) result.limit = Number(value)
    else return null
  }
  // --limit, --product and the confirmation say what is written, so they belong to --apply.
  if (planned && result.apply) return null
  if (!result.apply && (result.limit !== undefined || result.onlySkus.length > 0 || result.confirmOnceIms.length > 0 || result.confirmWithdrawals !== undefined)) return null
  return result
}

export type ImportCliOptions = {
  argv?: readonly string[]
  stdout?: Pick<Console, 'log'>
  stderr?: Pick<Console, 'error'>
  /** Test seams. Absent: the connected shop, its host name, the real lock, switches and pictures. */
  port?: () => ProductMasterReadPort
  shopHosts?: () => Promise<string[]>
  pictureHosts?: () => Promise<string[]>
  /** Test seam: stops the run between two products, as SIGINT and SIGTERM do. */
  signal?: AbortSignal
  lock?: typeof acquirePinnedAdvisoryLockOrNull
  enabled?: () => Promise<boolean>
  maintenance?: () => Promise<{ enabled: boolean }>
  ingest?: ApplyOptions['ingest']
  disconnect?: () => Promise<void>
}

async function connectedShopHosts(): Promise<string[]> {
  const row = await db.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } })
  try {
    return row?.value ? withWww([new URL(row.value).hostname]) : []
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
  const { losing, shown, brake } = plan.withdrawals
  if (brake) stdout.log(`MANY WITHDRAWALS: this run would take ${losing} of ${shown} products now shown out of the webshop. --apply writes nothing unless given --confirm-withdrawals ${losing}.`)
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
  if (plan.lockedUnknownOrigin > 0) stdout.log(`Translations locked against machine drafts because the shop does not say where they come from: ${plan.lockedUnknownOrigin}`)
  if (plan.linksToTranslations > 0) stdout.log(`IMS products linked to a translation in the shop, not to the English post: ${plan.linksToTranslations}`)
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
  let file: string | null = null
  const beside = () => `${file}.writing`
  /** The whole report beside the file, then renamed over it. */
  const write = async (content: unknown) => {
    if (!file) return
    // Each text cleaned before it becomes JSON: cleaned afterwards, an escaped quote could be cut in two.
    const text = `${JSON.stringify(content, (_, value: unknown) => (typeof value === 'string' ? withoutQueries(value) : value), 2)}\n`
    await rm(beside(), { force: true })
    await writeFile(beside(), text, { flag: 'wx', mode: 0o600 })
    await chmod(beside(), 0o600)
    await rename(beside(), file)
  }
  let latest: (() => ImportReport) | null = null
  const stop = new AbortController()
  const onSignal = () => stop.abort()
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
    if (args.report !== undefined) {
      try {
        // Tried now: the folder takes a new file, and what is there is a file. A report that was there is kept until there is one to put in its place.
        const there = await stat(args.report).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        if (there && !there.isFile()) throw new Error('not a file')
        file = args.report
        // A name of its own, made new: no file that is there is opened.
        const trial = `${args.report}.try-${randomUUID()}`
        await (await open(trial, 'wx', 0o600)).close()
        await rm(trial)
      } catch {
        file = null
        stderr.error(`Refused: the report file cannot be written: ${args.report}`)
        return 3
      }
    }
    const port = (options.port ?? (() => productMasterReadPort(signedProductMasterTransport())))()
    const named = options.pictureHosts ? { hosts: await options.pictureHosts(), invalid: [] } : await getProductImportPictureHostSetting()
    if (named.invalid.length > 0) stderr.error(`Left out of product_import_picture_hosts, because it is no host name: ${named.invalid.join(', ')}`)
    const hosts = { shopHosts: await (options.shopHosts ?? connectedShopHosts)(), pictureHosts: named.hosts }
    const report = async (content: ImportPlan | ImportReport) => {
      if (!file) return
      await write(content)
      stdout.log(`The full lists are in ${args.report}`)
    }

    if (!args.apply) {
      const plan = await planProductMasterImport(port, hosts)
      printPlan(stdout, plan)
      await report(plan)
      stdout.log('Nothing was written.')
      return plan.complete ? 0 : 5
    }

    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    let done: ImportReport
    let sinceWritten = 0
    try {
      done = await applyProductMasterImport(port, {
        ...hosts, limit: args.limit, ...(args.onlySkus.length > 0 && { onlySkus: args.onlySkus }), confirmOnceIms: args.confirmOnceIms, confirmWithdrawals: args.confirmWithdrawals,
        ...(options.ingest && { ingest: options.ingest }),
        signal: options.signal ?? stop.signal,
        started: (current) => { latest = current },
        progress: async () => {
          sinceWritten += 1
          if (sinceWritten === 1 || sinceWritten % 25 === 0) await write({ ...latest!(), endedEarly: true })
        },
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
    if (done.needsPerson > 0) stdout.log(`Left out until a person puts it right: ${done.needsPerson} (in the lists above)`)
    if (done.endedEarly) stderr.error('The run was stopped before its last product.')
    await report(done)
    if (done.run.failed.length > 0 || done.endedEarly) return 5
    if (done.run.busy.length > 0) return 4
    return done.needsPerson > 0 ? 6 : 0
  } catch (error) {
    // Never print the error: it can carry a signed address or connection details. The class is enough to act on.
    stderr.error(`The import failed${error instanceof Error && error.name ? ` (${error.name})` : ''}.`)
    const partial = latest as (() => ImportReport) | null
    if (partial) await write({ ...partial(), endedEarly: true }).catch(() => {})
    return 5
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    await lock?.release()
    if (options.disconnect) await options.disconnect()
    else await db.$disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runImportCli().then((code) => process.exit(code), () => process.exit(5))
}
