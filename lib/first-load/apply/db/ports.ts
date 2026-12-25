/**
 * THE DATABASE PORTS: the real implementations of what the runner core is handed.
 *
 *   journal        a durable table, true compare-and-swap (journal.ts)
 *   observe        what the database holds per step, in the file's normal form (observe.ts)
 *   preflight      the rails before anything is written (rails.ts)
 *   recheckRails   the same rails again inside each step's lock (rails.ts)
 *   withStepLock   a session advisory lock per step on a pinned connection (lock.ts)
 *   execute        the application's own importers as a system actor, in calls of bounded size (execute.ts)
 *   verify         the post-run verification and census (verify.ts); supplied when the caller gives `verification`
 *
 * The target database is whatever DATABASE_URL names, because that is where the importers write; the CLI slice is what picks and confirms it
 * (name and system id) and refuses anything but an empty or rehearsal database. These ports add the data-level refusal (rails.ts: a first run needs an empty target).
 */
import type { ApplyStepId } from '../constants'
import type { ApplyPorts, RailTally } from '../orchestrate'
import type { PreparedRun } from '../prepared'
import { createExecutor } from './execute'
import { createJournal, loadFacts, setFactOnce } from './journal'
import { judgeStockExtractedAt } from '../manifest'
import { OPENING_STOCK_CUTOFF_FACT } from '@/lib/first-load/opening-stock-cutoff'
import { SKU_RENAMES_SHA256_FACT, skuRenamesFactOf } from '@/lib/first-load/sku-renames-fact'
import { db } from '@/lib/db'
import { StepLockError, type StepLock } from '../orchestrate'
import { withRunLease, withStepLock } from './lock'
import { observeStep } from './observe'
import { QuiesceError, currentTaxProfiles, evaluateRailResults, quiesceProblems, type RailResult } from './rails'
import { importSupplierTaxRates } from './tax-import'
import type { PreloadReaders } from './preload-rails'
import { DATABASE_READ_FAILED } from './observe'
import { ObservationError } from '../residual'
import { captureTaxBaseline } from './attribution'
import { captureBaseline, createVerifier, type VerifyDeps } from './verify'

/** The run-record fact that names the restore point taken before the first write (recorded once). */
export const RESTORE_POINT_FACT = 'restorePoint'

export interface DbPortsOptions {
  /** Who the activity log names for the rows the importers write. */
  operator: string
  /**
   * What the post-run verification needs. Without it the ports supply no `verify`, and a finished load ends APPLIED_UNVERIFIED (exit 8), which is not a success.
   * With it the census baseline is recorded at the start of the first step.
   */
  verification?: VerifyDeps
  /** The restore point the command took before this load: recorded once on the run record, so a resume can find and check it. */
  restorePoint?: { path: string; sha256: string; bytes: number }
  /** Test seam: the readers of the pre-load rails (crontab, connector settings). The command passes none and the real ones are used. */
  preload?: PreloadReaders
  /** Test seam: the size of one importer call. */
  maxRowsPerCall?: number
  /** Test seam: awaited after each importer call. */
  afterCall?: (step: ApplyStepId, call: number) => Promise<void>
}

/** Before every importer call: the step lock is live (pg_locks), and the run record is still this load's and still running. */
function guardBeforeCall(prepared: PreparedRun, expectedVersion: () => number | null) {
  return async (_step: ApplyStepId, lock: StepLock): Promise<void> => {
    if (!lock) throw new StepLockError('lost')
    await lock.assertLive()
    // And again nobody else is connected: a session that appears between two calls stops the file before the next one.
    if ((await quiesceProblems()).length > 0) throw new QuiesceError()
    let row
    try {
      row = await db.firstLoadApplyRun.findFirst({ select: { manifestDigest: true, runId: true, status: true, version: true } })
    } catch {
      throw new StepLockError('unavailable')
    }
    if (row === null || row.manifestDigest !== prepared.manifestDigest || row.runId !== prepared.manifest.runId || row.status !== 'RUNNING') throw new StepLockError('lost')
    // The record is still the version THIS runner last saved: a runner that was displaced (another one advanced the journal) stops before its next call, not at its next save.
    const expected = expectedVersion()
    if (expected !== null && row.version !== expected) throw new StepLockError('lost')
  }
}

export function createDbPorts(prepared: PreparedRun, options: DbPortsOptions): ApplyPorts {
  // Every evaluation of every rail, kept for the report: a rail that refused ONCE during the run is refused in the report, whatever a later evaluation said.
  const tally = new Map<string, RailTally>()
  const note = (results: RailResult[]): string[] => {
    for (const r of results) {
      const t = tally.get(r.id) ?? { id: r.id, evaluations: 0, refusals: 0, detail: '' }
      t.evaluations += 1
      if (r.problems.length > 0) t.refusals += 1
      if (r.detail !== '') t.detail = r.detail
      tally.set(r.id, t)
    }
    return results.flatMap((r) => r.problems)
  }
  // The journal version this runner last read or saved, so the per-call guard can tell that another runner has moved the record.
  const baseJournal = createJournal()
  let knownVersion: number | null = null
  const journal: ApplyPorts['journal'] = {
    async load() {
      const record = await baseJournal.load()
      knownVersion = record?.version ?? null
      return record
    },
    async save(record, expectedVersion) {
      await baseJournal.save(record, expectedVersion)
      knownVersion = record.version
    },
  }
  return {
    journal,
    observe: (step) => observeStep(prepared, step),
    railTally: () => [...tally.values()],
    preflight: async ({ resuming }) => {
      const problems = note(await evaluateRailResults(prepared, { phase: 'preflight', resuming, step: null }, options.preload))
      // The stock extract instant is judged against THIS apply instant before anything is written (a plan reports it too).
      // Judged here only while the cut-off is NOT yet on the run record, so a verification-only resume of an APPLIED run (and any resume of a run that got past the first opening-stock
      // write) after 45 days is not refused over a digest-bound value that cannot be corrected. A resume that still has opening-stock writes to make is also judged by the
      // before-first-write recheck below, on purpose: the fact records the instant, not that the stock was loaded. The refusal is filed under its own rail so the report names it.
      const extractedAt = prepared.manifest.stockExtractedAt
      if (prepared.steps.some((st) => st.step === 'opening-stock') && extractedAt !== null && (await loadFacts())[OPENING_STOCK_CUTOFF_FACT] === undefined) {
        const refusal = judgeStockExtractedAt(extractedAt, Date.now())
        const found = note([{ id: 'stock-extract-age', problems: refusal === null ? [] : [refusal], detail: '' }])
        problems.push(...found)
      }
      return problems
    },
    // A recheck happens inside a run that holds a record, so the target is by definition not "fresh": emptiness is a preflight rail only.
    recheckRails: async (step, phase) => {
      const problems = note(await evaluateRailResults(prepared, { phase: 'recheck', resuming: true, step }, options.preload))
      // The census starting point: once, after the rails passed at the start of a step and before any importer call of it. The first step of the first attempt records it; later calls change nothing.
      if (problems.length === 0 && phase === 'step-start' && (options.verification || options.restorePoint)) {
        try {
          // The tax content first (before any import of this run), then the census baseline: a baseline on the record always has its tax content beside it.
          if (options.verification) { await captureTaxBaseline(); await captureBaseline() }
          if (options.restorePoint) await setFactOnce(RESTORE_POINT_FACT, options.restorePoint)
        } catch {
          throw new ObservationError(DATABASE_READ_FAILED)
        }
      }
      // The digest of the sku-renames list this load ran with (the prepared report's own input; `none` when it had no list), recorded once with the first step: the pack's R14 compares it with the list its export manifest names.
      if (problems.length === 0 && phase === 'step-start') {
        const renamesFact = skuRenamesFactOf(prepared.report)
        if (renamesFact !== null) {
          try { await setFactOnce(SKU_RENAMES_SHA256_FACT, renamesFact) } catch { throw new ObservationError(DATABASE_READ_FAILED) }
        }
      }
      // Just before the first OPENING-STOCK write, with every rail holding: the instant the Qoblex stock was EXTRACTED (the manifest's stockExtractedAt, bound into the digest), recorded once (o3d-hqvrp.92).
      // Sales completed before it are already in the quantities this step loads; the storefront order import consumes stock only for orders completed at or after it. Re-judged here against THIS apply instant
      // (the manifest was parsed earlier). The first recording counts: a resume or re-run cannot move it.
      if (problems.length === 0 && step === 'opening-stock' && phase === 'before-first-write') {
        const extractedAt = prepared.manifest.stockExtractedAt
        const refusal = extractedAt === null ? 'apply manifest stockExtractedAt is required when opening-stock is a step' : judgeStockExtractedAt(extractedAt, Date.now())
        if (refusal !== null || extractedAt === null) return note([{ id: 'stock-extract-age', problems: [refusal ?? 'stockExtractedAt missing'], detail: '' }])
        try { await setFactOnce(OPENING_STOCK_CUTOFF_FACT, new Date(extractedAt).toISOString()) } catch { throw new ObservationError(DATABASE_READ_FAILED) }
      }
      // Just before the first SUPPLIER write, with every rail holding: a purchase tax type with no IMS rate is imported from the stored Xero list (tax-import.ts; the rates and the run fact
      // `purchaseTaxImport` commit in ONE transaction), then the supplier tax rail is evaluated again WITHOUT the import allowance - the rates must now exist and be unique. The step lock is held and the run record exists; tax_rates is a table the runner may write.
      if (problems.length === 0 && step === 'suppliers' && phase === 'before-first-write') {
        const imported = await importSupplierTaxRates(prepared)
        if (imported.problems.length > 0) return note([{ id: 'tax-rates', problems: imported.problems, detail: '' }])
        return note(await evaluateRailResults(prepared, { phase: 'recheck', resuming: true, step, strictSupplierTax: true }, options.preload))
      }
      // Just before the first purchase-order write, with every rail holding: record which accounting profile each tax lookup of the file resolves to. Only the first recording counts.
      if (problems.length === 0 && step === 'purchase-orders' && phase === 'before-first-write') await setFactOnce('taxProfiles', await currentTaxProfiles(prepared))
      return problems
    },
    withStepLock,
    withRunLease,
    verify: options.verification ? createVerifier(options.verification.preload === undefined && options.preload !== undefined ? { ...options.verification, preload: options.preload } : options.verification) : undefined,
    execute: createExecutor({ runId: prepared.manifest.runId, operator: options.operator, maxRowsPerCall: options.maxRowsPerCall, beforeCall: guardBeforeCall(prepared, () => knownVersion), afterCall: options.afterCall }),
  }
}
