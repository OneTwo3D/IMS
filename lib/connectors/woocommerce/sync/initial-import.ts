/**
 * WooCommerce order backfill — background job.
 *
 * Imports the orders the operator selected under Settings -> Sync -> WooCommerce
 * -> "Import order statuses" as SalesOrders via importWcOrder. Historical demand
 * data import is handled separately by the forecast module.
 *
 * The status list used to be hardcoded here as `processing,pending,on-hold`
 * while the same setting governed every other pull route (o3d-tj6v follow-up).
 * That made the checkboxes a lie on the ONE import that runs on every new
 * installation: unticking `on-hold` still backfilled on-hold orders, and the
 * only place that said otherwise was the sentence on this card. The list now
 * comes from `getWcPullStatuses('initial')` like every other pull route, and the
 * Sync page prints the resolved list before the button is pressed.
 */

import { advancePullCursor, wcPullCursorCandidate } from './read-cursor'
import { readOpeningStockCutoff } from './opening-stock-cutoff'
import { after } from 'next/server'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { notify } from '@/lib/notifications'
import { wcFetch, MAX_WC_PAGE_WALK_PAGES, describeUnendedWcPageWalk, describeUnreadWcPage } from '../api'
import { getWcPullStatuses, importWcOrder } from './order-import'
import { isWcBlockedImportReason } from './order-admission'
import { WC_NO_STATUSES_SELECTED_MESSAGE } from '../order-status-filter'
import type { WcFullOrder } from './types'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type InitialImportProgress = {
  status: 'idle' | 'running' | 'done' | 'error'
  message: string
  activeOrdersImported: number
  activeOrdersSkipped: number
  /**
   * Orders a deterministic guard refused (an unmapped tax rate, a coupon that does not reconcile),
   * each one durably recorded in the by-id refusal queue and listed under Sync > Exceptions. They are
   * NOT errors and NOT progress: the pass may complete over them because the drain now owns them.
   * Optional because progress saved before this field existed does not carry it.
   */
  ordersBlocked?: number
  /**
   * The blocked orders that need a MANUAL import (the strict store-credit reconcile refused them and will keep refusing them): order
   * number, reason and the difference, for the first-load report. A subset of `ordersBlocked`, capped at MANUAL_IMPORT_REPORT_CAP
   * entries (`manualImportTotal` is the uncapped count). Optional because progress saved before this field existed does not carry it.
   */
  manualImportOrders?: Array<{ orderNumber: string; reason: string; difference: string; tolerance: string; currency: string }>
  manualImportTotal?: number
  totalOrders: number
  currentPage: number
  totalPages: number
  errors: string[]
}

const JOB_KEY = 'initial_order_import_job'

/**
 * Decide whether an initial-import pass counts as COMPLETE (which unlocks ongoing
 * live order sync) or FAILED. A pass that errored on every order and imported
 * nothing must NOT count as complete — otherwise the UI shows a dead-end
 * "completed" with no orders, live sync stays silently gated off, and there's no
 * way to retry. A pass that imported/reconciled at least one order, or had no
 * active orders to import, is complete (per-order errors are surfaced but don't
 * block, since live sync of new orders can still proceed).
 *
 * A BLOCKED ORDER THAT IS RECORDED IS NOT AN ERROR HERE (the blocked-orders fix). An order a guard
 * refused (an unmapped tax rate, a coupon that does not reconcile) used to come back as a bare
 * `success: false`, was counted in `errorCount`, and was outvoted by the orders that did import: the
 * pass completed, `last_wc_order_sync_at` moved to now and nothing ever read the order again. Such an
 * order now leaves a durable by-id row and a notice under Sync > Exceptions BEFORE it comes back, and
 * the loop counts it as `ordersBlocked`, which is neither progress nor an error. If the row could not
 * be written the result carries `unrecordedRefusal` and the rule below applies.
 *
 * EXCEPT FOR AN UNRECORDED REFUSAL, WHICH BLOCKS COMPLETION ON ITS OWN (o3d-batch-ret r15,
 * Codex HIGH). "Per-order errors don't block" is true of every error this loop can otherwise
 * produce, because every one of them leaves the order where the NEXT pass will find it: it is
 * still in the `?status=` page, still absent from `shopping_order_links`, still re-fetched. An
 * unrecorded admission refusal is the one error that is not like that. The order was refused, the
 * refusal was not written down, and marking the pass complete does two irreversible things at
 * once — it stamps `wc_initial_import_completed`, so this backfill never runs again, and it
 * writes `last_wc_order_sync_at` to now, so the ongoing `?modified_after=` sweep starts AFTER the
 * order it just skipped. A historical order is not redelivered by anything: no webhook is coming,
 * there is no refusal row for the by-id drain, and the cursor is past it. It is gone.
 *
 * So the count is a separate input rather than part of `errorCount`. A mixed-success pass — nine
 * orders imported, one refusal that could not be recorded — is FAILED, and the operator retries a
 * backfill that is idempotent by construction (`importedOrderIds` skips what already landed).
 * AN INCOMPLETE READ IS THE ONE PER-PASS FAILURE THAT PROGRESS CANNOT OUTVOTE (o3d-xnwu). The
 * per-ORDER inputs are outvoted deliberately: some orders failed, the rest are in, and live sync can
 * carry the rest. A read that did not cover the collection is a different kind of statement — IMS
 * does not know how much of the store it has seen — and "imported at least one" is exactly the
 * condition a backfill truncated to its first page satisfies. Unlocking live sync on that leaves
 * every order it did not see permanently unimported: the live sweeps are cursor-based and the
 * backfill is the only thing that ever reads the history. So it is passed in separately and it fails
 * the pass outright, which is what makes the retry happen.
 *
 * AND "INCOMPLETE" HAS TWO CAUSES, NOT ONE (round 3, Codex CRITICAL). Round 2 gave this function
 * `truncatedRead` — the walk never reached an empty page — and wrote that "every other input here is
 * per-ORDER". That was false of an input the walk was already producing: a PAGE FETCH ERROR was
 * pushed into `errors` and the walk did `page++; continue`, skipping up to 100 orders and then
 * reaching an empty page perfectly normally. `truncatedRead` therefore read FALSE, `errorCount` was
 * outvoted by the orders that did import, and the pass returned COMPLETE over a hole in the middle.
 * The tail was checked and the middle was not — and a transient 500 or a timeout mid-walk is by far
 * the likelier of the two.
 *
 * `unreadPages` is that second cause, and it is deliberately NOT folded into `truncatedRead`: they
 * need different sentences in front of an operator (one says "we never saw the end", the other says
 * "page 7 is missing"), and collapsing them is how the first came to stand for both.
 *
 * THE THREE BLOCKING INPUTS ARE INDEPENDENT, AND NONE OF THEM IS THE OTHERS' SPECIAL CASE
 * (merge of o3d-batch-ret into o3d-xnwu). `truncatedRead` and `unreadPages` are statements
 * about the COLLECTION — which pages of the store were read at all. `unrecordedRefusals` is a
 * statement about an order that WAS read, was refused, and whose refusal could not be written
 * down. A pass can be any combination of the three, and folding the refusal count into
 * `errorCount` would resurrect exactly the defect the two branches independently found: an
 * input that progress is allowed to outvote. So all three are checked before `madeProgress` is
 * ever computed, and each keeps its own sentence for the operator.
 */
export function decideInitialImportOutcome(input: {
  imported: number
  skipped: number
  errorCount: number
  /** Orders refused whose durable by-id retry row could not be confirmed. See above. */
  unrecordedRefusals: number
  /** The order walk never reached an empty page, so how much of the store was read is unknown. */
  truncatedRead?: boolean
  /**
   * Pages whose fetch failed, so their rows were NEVER READ — a hole in the middle of the
   * collection, which reaching an empty page later does not reveal.
   */
  unreadPages?: number
}): 'complete' | 'failed' {
  // All three before `madeProgress`, because being outvoted by progress is the one thing each of
  // them exists to be immune to. `unrecordedRefusals` is REQUIRED and the other two are optional
  // by deliberate asymmetry: a caller that forgets the refusal count silently re-opens o3d-batch-ret
  // r15, whereas a caller with no page walk to describe genuinely has nothing to say about pages.
  if (input.unrecordedRefusals > 0) return 'failed'
  if (input.truncatedRead || (input.unreadPages ?? 0) > 0) return 'failed'
  const madeProgress = input.imported > 0 || input.skipped > 0
  return input.errorCount > 0 && !madeProgress ? 'failed' : 'complete'
}

/** How many manual-import orders the progress record lists by name; the rest are counted and live under Sync > Exceptions. */
export const MANUAL_IMPORT_REPORT_CAP = 200
/** How many of them the one-line completion message names. */
const MANUAL_IMPORT_MESSAGE_NAMES = 10

const INITIAL_PROGRESS: InitialImportProgress = {
  status: 'idle',
  message: '',
  activeOrdersImported: 0,
  activeOrdersSkipped: 0,
  ordersBlocked: 0,
  manualImportOrders: [],
  manualImportTotal: 0,
  totalOrders: 0,
  currentPage: 0,
  totalPages: 0,
  errors: [],
}

// ---------------------------------------------------------------------------
// Progress persistence — stored in the settings table
// ---------------------------------------------------------------------------

async function saveProgress(progress: InitialImportProgress) {
  await db.setting.upsert({
    where: { key: JOB_KEY },
    create: { key: JOB_KEY, value: JSON.stringify(progress) },
    update: { value: JSON.stringify(progress) },
  })
}

export async function getInitialImportProgress(): Promise<InitialImportProgress> {
  const row = await db.setting.findUnique({ where: { key: JOB_KEY } })
  if (!row?.value) return INITIAL_PROGRESS
  try { return JSON.parse(row.value) } catch { return INITIAL_PROGRESS }
}

// ---------------------------------------------------------------------------
// Start the import as a background job
// ---------------------------------------------------------------------------

export async function startInitialImport(): Promise<void> {
  const current = await getInitialImportProgress()
  if (current.status === 'running') return

  // Check if already completed
  const completedSetting = await db.setting.findUnique({ where: { key: 'wc_initial_import_completed' } })
  if (completedSetting?.value === 'true') return

  const progress: InitialImportProgress = {
    ...INITIAL_PROGRESS,
    manualImportOrders: [],
    status: 'running',
    message: 'Preparing active order import\u2026',
  }
  await saveProgress(progress)

  after(() => runInitialImport(progress).catch(async (e) => {
    progress.status = 'error'
    progress.message = String(e)
    progress.errors.push(String(e))
    await saveProgress(progress)
  }))
}

// ---------------------------------------------------------------------------
// The actual import logic
// ---------------------------------------------------------------------------

/**
 * What one pass did, for the rehearsal harness (scripts/rehearse-woo-import.ts). `startInitialImport`
 * ignores it. `stamped` is true only when THIS call wrote the one-shot completion stamp.
 */
export type InitialImportRunResult = {
  outcome: 'not-run' | 'complete' | 'failed' | 'threw'
  stamped: boolean
  statuses: string[]
  unrecordedRefusals: number
  progress: InitialImportProgress
}

export type InitialImportRunOptions = {
  /**
   * Default true: a pass judged complete writes `wc_initial_import_completed` and `last_wc_order_sync_at`,
   * the two irreversible writes described above. A REHEARSAL passes false: the pass still reads, imports
   * and judges exactly as a real one does, but writes neither stamp, so the real button is still armed
   * afterwards. Only scripts/rehearse-woo-import.ts passes false; the Sync page never does.
   */
  stampCompletion?: boolean
}

export async function runInitialImport(
  progress: InitialImportProgress,
  options: InitialImportRunOptions = {},
): Promise<InitialImportRunResult> {
  const stampCompletion = options.stampCompletion !== false
  const runResult: InitialImportRunResult = { outcome: 'not-run', stamped: false, statuses: [], unrecordedRefusals: 0, progress }
  // The completion cursor is the time the pass STARTED, less the overlap (read-cursor.ts), not the time it finished:
  // an order that changed after its page was read must stay ahead of the first `modified_after` sweep.
  const readStartedAtMs = Date.now()
  try {
    const statuses = await getWcPullStatuses('initial')
    // The poll's resolved list AS OF THIS RUN'S START, taken with the list the import reads. It is what the poll
    // fingerprint will claim at the stamp: re-reading the selection there would claim a status added mid-run that
    // this import never read, and the next poll would then see no widening.
    const pollStatusesAtStart = await getWcPullStatuses('poll')
    runResult.statuses = statuses

    // No statuses selected is an instruction, not an unset setting. Marking the
    // import COMPLETE here would unlock live order sync on a configuration that
    // imports nothing, so surface it as an error the Sync page offers a retry
    // for \u2014 the operator ticks a status and presses the button again.
    if (statuses.length === 0) {
      progress.status = 'error'
      progress.message = WC_NO_STATUSES_SELECTED_MESSAGE
      progress.errors.push(WC_NO_STATUSES_SELECTED_MESSAGE)
      await saveProgress(progress)
      await logActivity({
        entityType: 'IMPORT',
        tag: 'import',
        action: 'failed',
        level: 'WARNING',
        description: `Active WC order import did not run: ${WC_NO_STATUSES_SELECTED_MESSAGE}`,
        resolveUser: false,
      })
      notify({
        type: 'error',
        title: 'Active Order Import Failed',
        message: WC_NO_STATUSES_SELECTED_MESSAGE,
        actionUrl: '/sync',
      })
      return runResult
    }

    progress.message = `Importing orders (${statuses.join(', ')})\u2026`
    await saveProgress(progress)

    // Deduplication: pre-load existing WooCommerce order links.
    const existingOrders = await db.shoppingOrderLink.findMany({
      where: { connector: 'woocommerce' },
      select: { externalOrderId: true },
    })
    const importedOrderIds = new Set(existingOrders.map((o) => Number(o.externalOrderId)))

    let page = 1
    let totalPages = 1
    // Orders the admission boundary refused whose durable by-id retry row could not be confirmed.
    // Counted separately from `progress.errors` because it decides a different question: not "how
    // did this pass go" but "may this pass advance the cursor at all" (r15).
    let unrecordedRefusals = 0
    // o3d-xnwu: the walk ends on an EMPTY PAGE, not on `x-wp-totalpages`. This is the run that
    // GATES live order sync — an initial import truncated to 100 orders by a store that sends no
    // readable page count would unlock live sync over a store IMS has mostly never seen.
    let endedOnEmptyPage = false
    // Pages whose fetch failed after every attempt. A hole in the MIDDLE, which endedOnEmptyPage —
    // a statement about the TAIL — cannot see (round 3, Codex CRITICAL).
    let unreadPages = 0

    while (page <= MAX_WC_PAGE_WALK_PAGES) {
      progress.currentPage = page
      progress.message = `Fetching orders (${statuses.join(', ')})\u2026 page ${page}${totalPages > 1 ? ` / ${totalPages}` : ''}`
      await saveProgress(progress)

      let result: Awaited<ReturnType<typeof wcFetch>> | null = null
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          result = await wcFetch('/orders', {
            status: statuses.join(','),
            per_page: '100',
            page: String(page),
            orderby: 'date',
            order: 'asc',
          })
          if (!result.error) break
        } catch (fetchErr) {
          result = { data: null, totalPages: 0, totalItems: 0, error: String(fetchErr) }
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000))
      }

      if (!result || result.error) {
        // A PAGE THAT WAS NEVER READ IS A HOLE, AND THE WALK STOPS ON IT (round 3, Codex CRITICAL).
        //
        // This used to `page++; continue`. The skipped page's orders were never imported, the walk
        // went on to reach an empty page, and `endedOnEmptyPage` was therefore TRUE — so the read
        // was recorded as complete, `wc_initial_import_completed` was written, live order sync was
        // unlocked and `last_wc_order_sync_at` advanced past orders nothing else will ever read.
        //
        // BREAKING rather than skipping is also what stops the ceiling turning a store outage into a
        // multi-day job (round 3, Codex HIGH). `unreadPages` already fails the pass, so the
        // remaining pages cannot change the outcome; continuing would spend up to
        // MAX_WC_PAGE_WALK_PAGES x (3 attempts x the request timeout + backoff) discovering that,
        // writing a progress row per page as it went.
        unreadPages++
        progress.errors.push(describeUnreadWcPage('initial order import', page, result?.error ?? 'unknown error'))
        break
      }

      totalPages = result.totalPages
      progress.totalPages = totalPages
      if (result.totalItems > 0) progress.totalOrders = result.totalItems
      const orders = result.data as WcFullOrder[]

      // THE ONLY PROOF OF AN ENDING (o3d-xnwu).
      if (orders.length === 0) {
        endedOnEmptyPage = true
        break
      }

      for (const order of orders) {
        if (importedOrderIds.has(order.id)) {
          progress.activeOrdersSkipped++
          continue
        }

        // Guarded (o3d-d82p): this loop works from a PAGE SNAPSHOT, and an
        // order can move to a withdrawal status between the page fetch and its
        // turn here. Ordinary webhooks are acknowledged as
        // initial_import_pending during this mode, so nothing else would catch
        // it — the order would land as paid PROCESSING with no marker and stay
        // warehouse-eligible until the next reconciliation.
        const { importWcOrderGuarded } = await import('./withdrawal')
        const guarded = await importWcOrderGuarded(
          order,
          // PREAUTHORISED (o3d-tj6v r5): the backfill fetched these with `?status=<selection>`
          // via `getWcPullStatuses('initial')`, so WooCommerce has already applied the operator's
          // choice. Gating them a second time here would judge the same orders twice.
          () => importWcOrder(order, {
            useWcDateAsCreatedAt: true,
            createAdmission: 'preauthorised-by-status-query',
          }),
        )
        if (guarded.outcome !== 'imported') {
          // 'hand-linked' too: handled outside import.
          progress.activeOrdersSkipped++
          continue
        }
        const importResult = guarded.result
        if (guarded.compensationFailed) {
          progress.errors.push(
            `WooCommerce order #${order.number}: imported, but applying the customer's withdrawal FAILED — the order is live and withdrawn`,
          )
        }
        if (importResult.success && importResult.orderId) {
          progress.activeOrdersImported++
        } else if (importResult.success && isWcBlockedImportReason(importResult.skipped)) {
          // BLOCKED BY A GUARD AND RECORDED (not imported, not an error). `importWcOrder` only
          // answers `success` with a `skipped` reason once the by-id queue row is confirmed
          // readable; a block it could not record comes back as `unrecordedRefusal` below and fails
          // the pass. So by this line the order is not lost: it is in the queue the fifteen-minute
          // drain re-reads, and under Sync > Exceptions, and the cursor may move past it.
          progress.ordersBlocked = (progress.ordersBlocked ?? 0) + 1
          if (importResult.manualImport) {
            const note = importResult.manualImport
            progress.manualImportTotal = (progress.manualImportTotal ?? 0) + 1
            const list = progress.manualImportOrders ?? (progress.manualImportOrders = [])
            if (list.length < MANUAL_IMPORT_REPORT_CAP) {
              list.push({
                orderNumber: String(order.number),
                reason: note.kind === 'credit_reconcile'
                  ? 'store credit does not reconcile with the order total'
                  : 'order total is below its lines, tax and shipping with no credit to explain it',
                difference: note.difference,
                tolerance: note.tolerance,
                currency: note.currency,
              })
            }
          }
        } else if (importResult.success) {
          progress.activeOrdersSkipped++
        } else {
          progress.errors.push(`Order #${order.number}: ${importResult.error}`)
          // The one error that must stop this pass completing, however well the rest went. The
          // order is refused, unrecorded, and behind the cursor this pass would write.
          if (importResult.unrecordedRefusal) unrecordedRefusals++
        }

        importedOrderIds.add(order.id)
      }

      page++
    }

    // A TRUNCATED READ IS RECORDED AND THEN CARRIED INTO THE OUTCOME (o3d-xnwu). Recording it as an
    // error alone would NOT have been enough: `decideInitialImportOutcome` treats any progress as
    // outvoting any error count, and a backfill truncated to its first page has made progress. It
    // is therefore passed in as its own input, which fails the pass and keeps live order sync
    // gated until a complete read succeeds.
    // Only when the walk RAN OUT. A walk stopped by an unread page has already said why, and adding
    // "it never reached an empty page" on top would describe our own break as the store's fault.
    if (!endedOnEmptyPage && unreadPages === 0) {
      progress.errors.push(describeUnendedWcPageWalk('initial order import', page - 1))
    }

    // -----------------------------------------------------------------------
    // Completion
    // -----------------------------------------------------------------------
    runResult.unrecordedRefusals = unrecordedRefusals
    const outcome = decideInitialImportOutcome({
      imported: progress.activeOrdersImported,
      skipped: progress.activeOrdersSkipped,
      errorCount: progress.errors.length,
      unrecordedRefusals,
      truncatedRead: !endedOnEmptyPage && unreadPages === 0,
      unreadPages,
    })

    runResult.outcome = outcome
    if (outcome === 'failed') {
      // Every order errored and nothing was imported \u2014 a systemic failure (e.g.
      // no storefront-synced warehouse). Do NOT mark the import complete: that
      // would falsely unlock live sync and leave a dead-end "done" state with no
      // retry. Surface it as an error so the UI shows Retry and live order sync
      // stays gated off until a real import succeeds.
      //
      // OR an order was refused and the refusal could not be written down (r15). OR the read did
      // not cover the collection, by either of its two causes (o3d-xnwu). Each of those says
      // something different from "everything failed" and is worded as itself below \u2014 the pass
      // may have imported most of the store, and the reason it must not complete is what it did
      // NOT get, not what it did.
      progress.status = 'error'
      // FOUR REASONS REACH HERE NOW AND THEY NEED FOUR SENTENCES (merge of o3d-batch-ret r15
      // into o3d-xnwu round 3). "0 of N imported" is false for any of the first three, each of
      // which imported everything it managed to. They are ordered by HOW MUCH IS UNKNOWN, widest
      // first, because that is what decides where the operator looks: a missing page hides up to
      // 100 orders, an unended walk hides an unbounded tail, and a refusal names the exact orders
      // it is about. Only ONE of them can be the message, but every one of them is also in
      // `progress.errors`, so ordering chooses the headline and hides nothing.
      progress.message = unreadPages > 0
        ? `Import incomplete \u2014 ${progress.activeOrdersImported} order${progress.activeOrdersImported === 1 ? '' : 's'} imported, but page ${progress.currentPage} could not be read, so up to 100 orders in the MIDDLE of the store were never seen. Retry; live order sync stays off until a complete read succeeds.`
        : !endedOnEmptyPage
          ? `Import incomplete \u2014 ${progress.activeOrdersImported} order${progress.activeOrdersImported === 1 ? '' : 's'} imported, but WooCommerce never returned an empty page, so how much of the store was read is unknown. Retry; live order sync stays off until a complete read succeeds.`
          : unrecordedRefusals > 0
            ? `Import held \u2014 ${unrecordedRefusals} order${unrecordedRefusals === 1 ? ' was' : 's were'} not imported and the durable retry row could not be written, so ${unrecordedRefusals === 1 ? 'it' : 'they'} would be stranded behind the sync cursor. Nothing was marked complete and the cursor was NOT advanced; ${progress.activeOrdersImported} order${progress.activeOrdersImported === 1 ? '' : 's'} did import and will be skipped on the retry. Resolve the cause and retry.`
            : `Import failed \u2014 0 of ${progress.totalOrders} order${progress.totalOrders === 1 ? '' : 's'} imported (${progress.errors.length} error${progress.errors.length === 1 ? '' : 's'}). Resolve the cause and retry; live order sync stays off until the initial import succeeds.`
      await saveProgress(progress)

      await logActivity({
        entityType: 'IMPORT',
        tag: 'import',
        action: 'failed',
        description: `Active WC order import failed: ${progress.message}`,
        resolveUser: false,
      })
      notify({
        type: 'error',
        title: 'Active Order Import Failed',
        message: progress.message,
        actionUrl: '/sync',
      })
      return runResult
    }

    // THE ONE-SHOT, IRREVERSIBLE STAMP. Skipped, and only skipped, by a rehearsal (stampCompletion: false).
    if (stampCompletion) {
      // READ AND VALIDATE THE CUTOFF BEFORE ANYTHING IS STAMPED. A read error or a malformed instant throws here, with the completion
      // stamp still unwritten, so the import fails retryably instead of unlocking live sync with no cursor.
      // The reconcile sweep always reads `completed`. Without a cursor of its own it would walk the store's whole completed history, so
      // it is seeded below at the opening-stock cutoff less the overlap (the same value the cursorless reconcile falls back to). No
      // cutoff on record (an empty install): nothing to seed, and the reconcile keeps its full first walk.
      const openingStockCutoff = await readOpeningStockCutoff()
      // The cursor and the selection it was earned under are ONE fact, written together, in one transaction WITH the completion stamp:
      // without the poll's fingerprint every reconcile carry is skipped (webhook-primary installs would never move
      // the poll cursor) and a later widening would be undetectable. The fingerprint is the poll list taken at
      // this run's START (`pollStatusesAtStart`), never a fresh read: a status added while the import ran was not
      // read, so the next poll must see it as a widening. The withdrawal statuses the import leaves out are
      // unlinked orders the importer skips anyway (see above).
      const pollFingerprint = JSON.stringify([...pollStatusesAtStart].sort())
      // The seeded reconcile cursor carries the selection it was earned under too (the poll list plus the `completed` every reconcile
      // adds), so a status added later is seen as a widening and read in full, which the cutoff-bounded cursor alone would never reach.
      const reconcileFingerprint = JSON.stringify([...new Set([...pollStatusesAtStart, 'completed'])].sort())
      await db.$transaction(async (tx) => {
        await tx.setting.upsert({
          where: { key: 'wc_initial_import_completed' },
          create: { key: 'wc_initial_import_completed', value: 'true' },
          update: { value: 'true' },
        })
        await tx.setting.upsert({
          where: { key: 'last_wc_order_sync_at_statuses' }, // wcCursorStatusesKey('last_wc_order_sync_at')
          create: { key: 'last_wc_order_sync_at_statuses', value: pollFingerprint },
          update: { value: pollFingerprint },
        })
        await advancePullCursor(tx, 'last_wc_order_sync_at', wcPullCursorCandidate(readStartedAtMs))
        if (openingStockCutoff) {
          await tx.setting.upsert({
            where: { key: 'last_wc_order_reconcile_at_statuses' }, // wcCursorStatusesKey('last_wc_order_reconcile_at')
            create: { key: 'last_wc_order_reconcile_at_statuses', value: reconcileFingerprint },
            update: { value: reconcileFingerprint },
          })
          await advancePullCursor(tx, 'last_wc_order_reconcile_at', wcPullCursorCandidate(openingStockCutoff.getTime()))
        }
      })
      runResult.stamped = true
    }

    progress.status = 'done'
    const parts: string[] = []
    if (progress.activeOrdersImported > 0) parts.push(`${progress.activeOrdersImported} active orders imported`)
    if (progress.activeOrdersSkipped > 0) parts.push(`${progress.activeOrdersSkipped} already imported`)
    if ((progress.ordersBlocked ?? 0) > 0) {
      const manual = progress.manualImportTotal ?? 0
      const selfClearing = (progress.ordersBlocked ?? 0) - manual
      if (selfClearing > 0) parts.push(`${selfClearing} blocked and listed under Sync > Exceptions (they import by themselves once the cause is fixed)`)
      if (manual > 0) {
        const named = (progress.manualImportOrders ?? []).slice(0, MANUAL_IMPORT_MESSAGE_NAMES)
          .map((o) => `#${o.orderNumber} (${o.reason}; difference ${o.difference} ${o.currency})`)
        const more = manual - named.length
        parts.push(`${manual} need a MANUAL import, listed under Sync > Exceptions: ${named.join(', ')}${more > 0 ? `, and ${more} more` : ''}`)
      }
    }
    if (progress.errors.length > 0) parts.push(`${progress.errors.length} errors`)
    if (parts.length === 0) parts.push('No active orders found')
    progress.message = parts.join(' \u00b7 ') + (stampCompletion ? '' : ' \u00b7 REHEARSAL: not stamped')
    await saveProgress(progress)

    await logActivity({
      entityType: 'IMPORT',
      tag: 'import',
      action: 'imported',
      description: `Active WC order import complete: ${progress.message}`,
      resolveUser: false,
    })

    notify({
      type: (progress.ordersBlocked ?? 0) > 0 ? 'warning' : 'success',
      title: 'Active Order Import Complete',
      message: progress.message,
      actionUrl: '/sync',
    })
    return runResult
  } catch (e) {
    runResult.outcome = 'threw'
    progress.status = 'error'
    progress.message = String(e)
    progress.errors.push(String(e))
    await saveProgress(progress)

    await logActivity({
      entityType: 'IMPORT',
      tag: 'import',
      action: 'imported',
      level: 'ERROR',
      description: `Active WC order import failed: ${String(e)}`,
      resolveUser: false,
    })

    notify({
      type: 'error',
      title: 'Active Order Import Failed',
      message: String(e),
      actionUrl: '/sync',
    })
    return runResult
  }
}

// ---------------------------------------------------------------------------
// Purge expired demand history (called from activity-cleanup cron)
// ---------------------------------------------------------------------------

export async function purgeExpiredDemandHistory(): Promise<number> {
  // Read retention from forecast settings, fall back to legacy key
  const forecastSetting = await db.setting.findUnique({ where: { key: 'forecast_retention_months' } })
  const legacySetting = !forecastSetting?.value
    ? await db.setting.findUnique({ where: { key: 'wc_initial_import_retention_months' } })
    : null
  const retentionMonths = Math.max(1, parseInt(forecastSetting?.value || legacySetting?.value || '24') || 24)
  const cutoff = new Date()
  cutoff.setMonth(cutoff.getMonth() - retentionMonths)

  const deleted = await db.stockMovement.deleteMany({
    where: {
      referenceType: { in: ['WcHistorical', 'WcInitialImport', 'CsvHistorical'] },
      createdAt: { lt: cutoff },
    },
  })

  if (deleted.count > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'cleanup',
      tag: 'system',
      description: `Purged ${deleted.count} expired demand history records (older than ${retentionMonths} months)`,
      metadata: { deletedCount: deleted.count },
      resolveUser: false,
    })
  }

  return deleted.count
}
