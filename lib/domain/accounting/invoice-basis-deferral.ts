/**
 * Unpaid-invoice deferral (FRS 102 s23.10) — DEFERRING THE REVENUE OF AN UNPAID INVOICE UNTIL THE GOODS SHIP.
 *
 * Group A1 defers an order's unshipped revenue (DR Sales / CR Unearned Revenue) once the order is PAID. An unpaid order
 * whose invoice IMS posted as AUTHORISED (a manual or B2B order: the invoice goes out when the order is created or a draft
 * is finalised) therefore keeps that revenue in Sales until payment, although the goods have not left.
 *
 * Behind `xero_defer_unpaid_invoiced_revenue_enabled` (default OFF; owner rulings 2026-11-26):
 *
 *  - ON, Group A1 also defers an UNPAID order, with exactly the machinery and accounts a paid order uses (only the
 *    part not yet shipped; shipments costed before the deferral stay in Sales), when IMS can PROVE its invoice reached
 *    Xero as an AUTHORISED document AT OR AFTER the instant the switch went on. Invoices already open at switch-on stay
 *    in Sales for manual review: nothing is backfilled. A DRAFT-mode invoice posts nothing in Xero and is never deferred.
 *  - The deferral is dated on the invoice's DOCUMENT day (the day Sales was credited) and stamped
 *    `revenueDeferralBasis = INVOICE` with that day in `revenueDeferralEventAt`. A2, Group B and the pre-batch refund
 *    adjustments date from it instead of the payment day, so each shipment releases its revenue on the day it ships.
 *  - A payment later removed from such an order only reopens the receivable: no chargeback credit note is raised,
 *    and the revenue-without-payment check does not apply (the order was never deferred because it was paid).
 *
 * OFF, nothing here is consulted by a write path: the basis columns stay NULL, and NULL reads as PAID everywhere.
 */
import { Prisma } from '@/app/generated/prisma/client'

import { recoverPostedBusinessDate } from '@/lib/domain/accounting/back-reference'
import { businessDay } from '@/lib/domain/accounting/daily-batch-event-date'
import { subtractMoney, toDecimal } from '@/lib/domain/math/decimal'
import { LEDGER_STANDING_SELECT, ledgerStanding, mayHaveReachedLedger } from '@/lib/domain/accounting/ledger-standing'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'

/** The switch (default OFF) and its switch-on instant, written by `npm run settings:set` (lib/domain/settings/system-switches.ts, which holds the same literals). */
export const INVOICE_BASIS_DEFERRAL_SWITCH_KEY = 'xero_defer_unpaid_invoiced_revenue_enabled'
export const INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY = 'xero_defer_unpaid_invoiced_revenue_enabled_at'

type SettingReader = Pick<Prisma.TransactionClient, 'setting'>
type SyncLogReader = Pick<Prisma.TransactionClient, 'accountingSyncLog'>

export type InvoiceBasisDeferralSwitch = { on: true; since: Date } | { on: false }

/**
 * ON only for the exact string `true` AND a readable switch-on instant. A switch turned on by a direct write (SQL, a
 * restore) has no instant to anchor "posted after switch-on", and reads OFF rather than deferring every open invoice.
 */
export async function readInvoiceBasisDeferralSwitch(client: SettingReader): Promise<InvoiceBasisDeferralSwitch> {
  // The switch first, and the instant only when it is on: with it off this is ONE read of one row.
  const value = (await client.setting.findUnique({ where: { key: INVOICE_BASIS_DEFERRAL_SWITCH_KEY }, select: { value: true } }))?.value
  if (value !== 'true') return { on: false }
  const raw = (await client.setting.findUnique({ where: { key: INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY }, select: { value: true } }))?.value
  if (typeof raw !== 'string' || raw.trim() === '') return { on: false }
  const since = new Date(raw.trim())
  if (Number.isNaN(since.getTime())) return { on: false }
  return { on: true, since }
}

/**
 * The unpaid orders Group A1 may consider under the switch. The proof below decides which of them are deferred; this
 * only narrows the read. Same exclusions as the paid selection.
 */
export const UNPAID_INVOICE_BASIS_A1_WHERE = {
  paidAt: null,
  revenueDeferredDate: null,
  // Deferred once, never again: a full refund clears `revenueDeferredDate` (the stored amount stays), and an order can stop being FULL afterwards.
  unearnedRevenueAmount: null,
  accountingInvoiceId: { not: null },
  status: { notIn: ['CANCELLED', 'DRAFT'] },
  refundStatus: { not: 'FULL' },
} satisfies Prisma.SalesOrderWhereInput

/** What the proof found for one order: the invoice's document day (UTC midnight), the day the deferral is dated. */
export type InvoiceBasisProof = { eventAt: Date }

type ProofRow = {
  type: string
  referenceId: string
  externalTransactionId: string | null
  status: string
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
  syncedAt: Date | null
  payload: unknown
}

function postingModeOf(payload: unknown): unknown {
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)._postingMode : undefined
}

/**
 * Pure: which orders carry PROOF that their invoice reached Xero as AUTHORISED at or after `since`.
 *
 * Proof is a SALES_INVOICE row of the order whose ledger standing is CONFIRMED_POSTED (the connector's own writeback,
 * never an operator's assertion; lib/domain/accounting/ledger-standing.ts), names the order's own invoice id, was synced
 * at or after `since`, was sent with posting mode `submitted` (AUTHORISED) and carries the document date it was sent with.
 * An order with any invoice row that may have reached the ledger in `draft` mode is refused, whatever else it has.
 * Anything less is not proof, and the order stays in Sales.
 */
export function provenInvoiceBasisOrders(
  orders: ReadonlyArray<{ id: string; accountingInvoiceId: string | null }>,
  rows: ReadonlyArray<ProofRow>,
  since: Date,
): Map<string, InvoiceBasisProof> {
  const proven = new Map<string, InvoiceBasisProof>()
  for (const order of orders) {
    if (!order.accountingInvoiceId) continue
    // An IMS parallel-phase DRAFT (beside Xeroom) is not an invoice row of the order: it neither proves nor spoils the proof.
    const own = rows.filter((row) => row.referenceId === order.id && !isParallelDraftSyncRow(row))
    if (own.some((row) => mayHaveReachedLedger(row) && postingModeOf(row.payload) === 'draft')) continue
    const create = own
      .filter((row) => row.type === 'SALES_INVOICE'
        && ledgerStanding(row) === 'CONFIRMED_POSTED'
        && row.settlementBasis === null
        && row.externalTransactionId === order.accountingInvoiceId
        && row.syncedAt !== null
        && row.syncedAt.getTime() >= since.getTime()
        && postingModeOf(row.payload) === 'submitted')
      .sort((a, b) => (a.syncedAt as Date).getTime() - (b.syncedAt as Date).getTime())[0]
    if (!create) continue
    const eventAt = recoverPostedBusinessDate((create.payload ?? {}) as Record<string, unknown>)
    if (!eventAt) continue
    proven.set(order.id, { eventAt })
  }
  return proven
}

/** Read the sync rows the proof needs and apply it. One query for the whole candidate set. */
export async function proveInvoiceBasisOrders(
  client: SyncLogReader,
  orders: ReadonlyArray<{ id: string; accountingInvoiceId: string | null }>,
  since: Date,
): Promise<Map<string, InvoiceBasisProof>> {
  if (orders.length === 0) return new Map()
  const rows = await client.accountingSyncLog.findMany({
    where: {
      referenceType: 'SalesOrder',
      referenceId: { in: orders.map((order) => order.id) },
      type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] },
    },
    select: { ...LEDGER_STANDING_SELECT, type: true, referenceId: true, syncedAt: true, payload: true },
  })
  return provenInvoiceBasisOrders(orders, rows, since)
}

/**
 * The day the order's deferral was made from, which A2, Group B and the pre-batch refund adjustments may not date
 * before: the invoice's document day for an INVOICE-basis deferral, the payment day otherwise (NULL basis = PAID,
 * which is every deferral made with the switch off — so with it off this is `businessDay(paidAt)`, as before).
 */
export function deferralAnchorDay(order: {
  paidAt: Date | null | undefined
  revenueDeferralBasis?: string | null
  revenueDeferralEventAt?: Date | null
}): string | null {
  if (order.revenueDeferralBasis === 'INVOICE') return businessDay(order.revenueDeferralEventAt)
  return businessDay(order.paidAt)
}

/** An INVOICE-basis deferral was not made because the order was paid: a removed payment owes no revenue unwind. */
export function isInvoiceBasisDeferral(order: { revenueDeferralBasis?: string | null }): boolean {
  return order.revenueDeferralBasis === 'INVOICE'
}

// ---------------------------------------------------------------------------------------------------------------------
// UNWINDING AN INVOICE-BASIS DEFERRAL WHOSE INVOICE IS GONE.
//
// The deferral (DR Sales / CR Unearned Revenue) was made because the invoice credited Sales. When that invoice is deleted
// or voided (IMS's document delete completing, or Xero reporting it VOIDED), Xero reverses the invoice's Sales credit but
// the deferral stays in Unearned Revenue, and nothing would ever release it: no shipment of a voided invoice recognises
// revenue, and a cancelled order never ships. So the moment IMS learns the invoice is gone it records the obligation on
// the order (`revenueDeferralUnwindOwedAt`, in the same transaction), and the daily batch posts the reversal
// (DR Unearned Revenue / CR Sales) for exactly what is still open, recording the pounds and the journal.
// ---------------------------------------------------------------------------------------------------------------------

export type InvoiceBasisUnwindReason = 'INVOICE_DELETED' | 'INVOICE_VOIDED'

type UnwindMarkClient = Pick<Prisma.TransactionClient, '$executeRaw'>

/**
 * Record that an INVOICE-basis deferral is owed an unwind. Idempotent: only an order deferred from its invoice, with no
 * unwind owed or done yet, is marked. Returns how many orders were marked. A PAID-basis deferral is never touched: its
 * deferral came from the payment, and the refund and chargeback paths own it.
 */
export async function markInvoiceBasisDeferralUnwindOwed(
  client: UnwindMarkClient,
  target: { orders?: ReadonlyArray<{ orderId: string; invoiceId: string }>; accountingInvoiceIds?: readonly string[] },
  reason: InvoiceBasisUnwindReason,
  at: Date = new Date(),
): Promise<number> {
  // o3d-04dyj R4-2: ONE statement per chunk, not one per invoice. Each order records WHICH invoice its unwind is for (the
  // cancel compares it), so the by-invoice form copies the order's own invoice id and the by-order form joins the pairs.
  const qualifies = Prisma.sql`so."accounting_revenue_deferral_basis" = 'INVOICE'::"RevenueDeferralBasis"
      AND so."accounting_revenue_deferred_date" IS NOT NULL
      AND so."accounting_revenue_deferral_unwind_owed_at" IS NULL
      AND so."accounting_revenue_deferral_unwound_amount" IS NULL`
  // LOW-5: a raw UPDATE bypasses Prisma's @updatedAt, so the row's updatedAt is bumped here.
  const touchedAt = new Date()
  // LOW-5: one pair per order, chosen deterministically (lowest invoice id) - an UPDATE ... FROM that matches an order twice
  // picks an arbitrary row, which would make the recorded invoice id nondeterministic.
  const pairByOrder = new Map<string, { orderId: string; invoiceId: string }>()
  for (const pair of [...(target.orders ?? [])].sort((a, b) => (a.orderId === b.orderId ? (a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0) : a.orderId < b.orderId ? -1 : 1))) {
    if (!pairByOrder.has(pair.orderId)) pairByOrder.set(pair.orderId, pair)
  }
  let marked = 0
  for (const ids of chunk([...new Set(target.accountingInvoiceIds ?? [])])) {
    marked += Number(await client.$executeRaw(Prisma.sql`
      UPDATE "sales_orders" so
         SET "accounting_revenue_deferral_unwind_owed_at" = ${at},
             "accounting_revenue_deferral_unwind_reason" = ${reason},
             "accounting_revenue_deferral_unwind_invoice_id" = so."accounting_invoice_id",
             "updatedAt" = ${touchedAt}
       WHERE so."accounting_invoice_id" = ANY(${ids}::text[]) AND ${qualifies}`))
  }
  for (const pairs of chunk([...pairByOrder.values()])) {
    marked += Number(await client.$executeRaw(Prisma.sql`
      UPDATE "sales_orders" so
         SET "accounting_revenue_deferral_unwind_owed_at" = ${at},
             "accounting_revenue_deferral_unwind_reason" = ${reason},
             "accounting_revenue_deferral_unwind_invoice_id" = v.invoice_id,
             "updatedAt" = ${touchedAt}
        FROM (SELECT unnest(${pairs.map((row) => row.orderId)}::text[]) AS order_id, unnest(${pairs.map((row) => row.invoiceId)}::text[]) AS invoice_id) v
       WHERE so."id" = v.order_id AND ${qualifies}`))
  }
  return marked
}

/** The facts the open deferral is reckoned from: all durable (order, shipment and refund rows), never sync-log rows, which retention deletes. */
export type OpenDeferralInputs = {
  unearnedRevenueAmount: Prisma.Decimal | number | string | null
  revenueDeferralUnwoundAmount?: Prisma.Decimal | number | string | null
  shipments: ReadonlyArray<{ shipmentJournalDate: Date | null; revenueRecognizedAmount: Prisma.Decimal | number | string | null }>
  refunds: ReadonlyArray<{ id: string; deferralAdjustmentRef?: string | null; unearnedReversedAmount: Prisma.Decimal | number | string | null; reversalStagingState?: string | null; accountingRetryRequired?: boolean | null }>
}

/**
 * Pure: how much of an order's deferral is still in Unearned Revenue — what A1 stored, less what its journaled shipments
 * recognised, less what each refund recorded taking out, less any unwind already posted. Exact decimals. A refund whose
 * reversal is not durably recorded (or still owes a retry) makes the figure unprovable: the caller refuses rather than
 * reverse a figure that may already have been taken (the refund path's own rule).
 */
export function openInvoiceBasisDeferral(order: OpenDeferralInputs, options: { ignoreUnwind?: boolean } = {}): { ok: true; open: Prisma.Decimal } | { ok: false; reason: string } {
  let open = toDecimal(order.unearnedRevenueAmount ?? 0)
  for (const shipment of order.shipments) {
    if (shipment.shipmentJournalDate) open = subtractMoney(open, shipment.revenueRecognizedAmount ?? 0)
  }
  for (const refund of order.refunds) {
    // A refund entered before the first run was netted out of the deferral itself (its adjustment journal); it took nothing later.
    if (refund.deferralAdjustmentRef) continue
    if (refund.accountingRetryRequired) return { ok: false, reason: `refund ${refund.id} still owes an accounting retry` }
    if (refund.unearnedReversedAmount != null) {
      open = subtractMoney(open, refund.unearnedReversedAmount)
    } else if (refund.reversalStagingState !== 'NOT_STAGED') {
      return { ok: false, reason: `refund ${refund.id} recorded no unearned-revenue reversal amount` }
    }
  }
  // `ignoreUnwind`: the figure a RE-deferral restores (what the deferral would be had it never been unwound).
  if (!options.ignoreUnwind) open = subtractMoney(open, order.revenueDeferralUnwoundAmount ?? 0)
  return { ok: true, open: open.isNegative() ? toDecimal(0) : open.toDecimalPlaces(2) }
}

/** The orders the daily batch owes an unwind: marked, and not yet unwound. */
export const INVOICE_BASIS_UNWIND_OWED_WHERE = {
  revenueDeferralBasis: 'INVOICE',
  revenueDeferredDate: { not: null },
  revenueDeferralUnwindOwedAt: { not: null },
  revenueDeferralUnwoundAmount: null,
} satisfies Prisma.SalesOrderWhereInput

/**
 * Which of these A1 deferral journals may have reached the ledger (judged by ledgerStanding: anything but PROVEN_NOT_POSTED
 * counts, so a queued journal counts, as it will post before or after the unwind and the account nets either way). A
 * deferral journal with no row at all, or only rows proven never sent, is not unwound: reversing a credit that never
 * landed would put the pounds into Sales twice.
 */
export async function deferralJournalsThatMayHavePosted(client: SyncLogReader, refs: readonly string[]): Promise<Set<string>> {
  if (refs.length === 0) return new Set()
  const rows = await client.accountingSyncLog.findMany({
    where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceId: { in: [...refs] } },
    select: { ...LEDGER_STANDING_SELECT, referenceId: true },
  })
  // No row at all is refused, never assumed: retention does not prune posted daily-batch rows, so a missing row is
  // as likely a cancelled, never-posted journal, and reversing it would put the pounds into Sales a second time.
  return new Set(rows.filter((row) => mayHaveReachedLedger(row)).map((row) => row.referenceId))
}

/** Prisma expands `{ in: [...] }` into one bind parameter per id; reads over many ids are chunked. */
export const INVOICE_BASIS_ID_CHUNK = 1000

function chunk<T>(items: readonly T[], size = INVOICE_BASIS_ID_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Orders read per page by the candidate scans below. */
export const INVOICE_BASIS_SCAN_PAGE = 500

/**
 * How far before the switch-on instant an order's own `updatedAt` may sit and still be a candidate. The invoice
 * writeback touches the order (`updatedAt` moves) at or just after the sync row's `syncedAt`, so a candidate's
 * `updatedAt` is never earlier than the switch-on instant by more than clock noise; the hour is slack, and the proof
 * still demands `syncedAt >= since`.
 */
const CANDIDATE_UPDATED_SLACK_MS = 60 * 60 * 1000

/**
 * The unpaid orders that may qualify, found from the ORDER side and bounded by time (o3d-04dyj R2-5): unpaid, undeferred,
 * invoiced orders touched at or after the switch-on instant, read in pages, then the proof over them. The read used to
 * start from every sales-invoice row synced since switch-on, which grows with every paid storefront invoice (a paid
 * order can never qualify) for the life of the switch; this one grows only with the unpaid orders. Open invoices from
 * before switch-on that nobody touched since are never read. Every `in` list is chunked. Returns the proofs, by order id.
 */
export async function findProvenInvoiceBasisCandidates(
  client: SyncLogReader & Pick<Prisma.TransactionClient, 'salesOrder'>,
  since: Date,
): Promise<Map<string, InvoiceBasisProof>> {
  const touchedSince = new Date(since.getTime() - CANDIDATE_UPDATED_SLACK_MS)
  const proofs = new Map<string, InvoiceBasisProof>()
  let cursor: string | undefined
  for (;;) {
    const page: Array<{ id: string; accountingInvoiceId: string | null }> = await client.salesOrder.findMany({
      where: { ...UNPAID_INVOICE_BASIS_A1_WHERE, updatedAt: { gte: touchedSince } },
      select: { id: true, accountingInvoiceId: true },
      orderBy: { id: 'asc' },
      take: INVOICE_BASIS_SCAN_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (page.length === 0) break
    for (const [id, proof] of await proveInvoiceBasisOrders(client, page, since)) proofs.set(id, proof)
    cursor = page[page.length - 1].id
    if (page.length < INVOICE_BASIS_SCAN_PAGE) break
  }
  return proofs
}

/** Proven unpaid orders in the order Group A1 takes them into its free slots: oldest invoice document day first, then id. */
export function invoiceBasisIdsInBatchOrder(proofs: ReadonlyMap<string, InvoiceBasisProof>): string[] {
  return [...proofs.keys()].sort((a, b) => {
    const byDay = (proofs.get(a) as InvoiceBasisProof).eventAt.getTime() - (proofs.get(b) as InvoiceBasisProof).eventAt.getTime()
    return byDay !== 0 ? byDay : (a < b ? -1 : a > b ? 1 : 0)
  })
}

type InvoiceBasisPreviewOrder = { id: string; orderNumber: string | null; externalOrderNumber: string | null; totalBase: Prisma.Decimal; taxBase: Prisma.Decimal; lines?: Array<{ totalBase: Prisma.Decimal }> }

/**
 * The unpaid-invoice rows a daily-batch PREVIEW lists, read the way the batch reads them (o3d-04dyj R2-4): every proven
 * order, in chunks (never a silent `slice`), and ISOLATED: a failure of the invoice-basis read is returned as `error`
 * for the preview to show, and the paid orders already listed are unaffected.
 */
export async function readUnpaidInvoiceBasisPreviewOrders(
  client: SyncLogReader & Pick<Prisma.TransactionClient, 'salesOrder'>,
  since: Date,
): Promise<{ rows: InvoiceBasisPreviewOrder[]; orderedIds: string[]; error: string | null }> {
  try {
    const proven = await findProvenInvoiceBasisCandidates(client, since)
    const rows: InvoiceBasisPreviewOrder[] = []
    for (const ids of chunk([...proven.keys()].sort())) {
      rows.push(...await client.salesOrder.findMany({
        where: { ...UNPAID_INVOICE_BASIS_A1_WHERE, id: { in: ids } },
        select: { id: true, orderNumber: true, externalOrderNumber: true, totalBase: true, taxBase: true, lines: { where: { giftCard: true }, select: { totalBase: true } } },
        orderBy: { id: 'asc' },
      }))
    }
    return { rows, orderedIds: invoiceBasisIdsInBatchOrder(proven), error: null }
  } catch (error) {
    return { rows: [], orderedIds: [], error: `the unpaid-invoice deferrals could not be read (${String(error)}); the paid orders above are unaffected` }
  }
}

/**
 * Unwound INVOICE-basis orders that may be RE-deferred: unwound (or unwound with nothing open), still carrying an invoice,
 * not cancelled, drafted or fully refunded. Whether the invoice is a NEW one proved AUTHORISED after the unwind was owed
 * is decided by the proof, per order.
 */
export const INVOICE_BASIS_REDEFER_WHERE = {
  revenueDeferralBasis: 'INVOICE',
  revenueDeferredDate: { not: null },
  revenueDeferralUnwoundAmount: { not: null },
  // Terminal: a re-deferral that was withheld (a refund or a full shipment while unwound) is never reconsidered.
  revenueRedeferralWithheldAt: null,
  // Closed without a refund by the operator: its unshipped units are gone for good, a later invoice must not put revenue back into Unearned.
  noRefundClosedAt: null,
  accountingInvoiceId: { not: null },
  status: { notIn: ['CANCELLED', 'DRAFT'] },
  refundStatus: { not: 'FULL' },
} satisfies Prisma.SalesOrderWhereInput

/**
 * The unwound orders that may be re-deferred this run, up to `limit` (o3d-04dyj R3-2). Candidates are read in pages by
 * id and PROVED a page at a time, and the scan carries on until `limit` are proven or the candidates run out: a fixed
 * window of the first N by id starved every candidate behind N orders that are not re-invoiced yet. Each order is
 * proved from the later of the switch-on instant and the instant its unwind was owed, from one read of the sync rows
 * per page. Returns the proofs in id order.
 */
export async function findProvenRedeferrals(
  client: SyncLogReader & Pick<Prisma.TransactionClient, 'salesOrder'>,
  switchSince: Date,
  limit: number,
): Promise<Map<string, InvoiceBasisProof>> {
  const proven = new Map<string, InvoiceBasisProof>()
  let cursor: string | undefined
  while (proven.size < limit) {
    const page: Array<{ id: string; accountingInvoiceId: string | null; revenueDeferralUnwindOwedAt: Date | null }> = await client.salesOrder.findMany({
      where: INVOICE_BASIS_REDEFER_WHERE,
      select: { id: true, accountingInvoiceId: true, revenueDeferralUnwindOwedAt: true },
      orderBy: { id: 'asc' },
      take: INVOICE_BASIS_SCAN_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (page.length === 0) break
    const rows = await client.accountingSyncLog.findMany({
      where: { referenceType: 'SalesOrder', referenceId: { in: page.map((order) => order.id) }, type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] } },
      select: { ...LEDGER_STANDING_SELECT, type: true, referenceId: true, syncedAt: true, payload: true },
    })
    for (const order of page) {
      if (proven.size >= limit) break
      const owedAt = order.revenueDeferralUnwindOwedAt
      const since = owedAt && owedAt.getTime() > switchSince.getTime() ? owedAt : switchSince
      const proof = provenInvoiceBasisOrders([order], rows, since).get(order.id)
      if (proof) proven.set(order.id, proof)
    }
    cursor = page[page.length - 1].id
    if (page.length < INVOICE_BASIS_SCAN_PAGE) break
  }
  return proven
}

/**
 * Unpaid-invoice deferral: is the invoice an INVOICE-basis deferral came from PROVEN gone? The deferral was made from an invoice
 * (`INVOICE` basis, dated), the unwind is owed or done, and the order still names THAT invoice (voided in Xero) or none (deleted
 * through IMS). A re-issued, live invoice is not "gone": it is credited by a refund like any other. ONE definition, shared by the
 * cancel and the no-refund close of a partly shipped order. (The stranded-Allocated check reads a deliberately looser "gone", because it
 * reports; it must not act.)
 */
export function isInvoiceGoneDeferral(order: {
  revenueDeferralBasis: string | null
  revenueDeferredDate: Date | null
  revenueDeferralUnwindOwedAt: Date | null
  revenueDeferralUnwoundAmount: unknown
  accountingInvoiceId: string | null
  revenueDeferralUnwindInvoiceId: string | null
}): boolean {
  return order.revenueDeferralBasis === 'INVOICE'
    && order.revenueDeferredDate !== null
    && (order.revenueDeferralUnwindOwedAt !== null || order.revenueDeferralUnwoundAmount !== null)
    && (order.accountingInvoiceId === null || order.accountingInvoiceId === order.revenueDeferralUnwindInvoiceId)
}

/**
 * Whether the nightly A1 unwind ALSO reverses this order's open Allocated Inventory debit: the unshipped units will never ship. A CANCELLED
 * order, or one the operator closed without a refund (`noRefundClosedAt`, set by that close). NOT any COMPLETED order: an ordinary order whose
 * invoice was voided can still be shipped and completed, and Group B relieves its debit shipment by shipment (an extra reversal would be
 * credited a second time).
 */
export function unwindReversesAllocatedDebit(order: { status: string; noRefundClosedAt?: Date | null }): boolean {
  return order.status === 'CANCELLED' || (order.noRefundClosedAt ?? null) !== null
}

/**
 * Appended to the nightly A1 unwind's refusal errors. A CANCELLED (or no-refund-closed) order's unwind also reverses whatever of the
 * Allocated Inventory debit (Group A2) the order still holds open, in the same run, so a refused unwind leaves that reversal owed too and
 * the operator reading the error needs to know it AND that the unwind is the only path: it must not be posted by hand (the unwind would
 * reverse it a second time). The reversal is retried by the same nightly run once the cause named in the error is fixed. Empty for any
 * other order, whose open debit the unwind does not touch.
 */
export function unwindRefusalAllocatedDebitNote(order: { status: string; noRefundClosedAt?: Date | null }): string {
  const tail = ' reverses any of its Allocated Inventory debit that is still open in the same run once the cause above is fixed; do NOT post that reversal by hand (the unwind is the only path for it and would reverse it a second time)'
  if (order.status === 'CANCELLED') {
    return `; this order is cancelled, so the nightly unwind${tail}`
  }
  return (order.noRefundClosedAt ?? null) !== null
    ? `; this order was closed without a refund, so the nightly unwind${tail}`
    : ''
}
