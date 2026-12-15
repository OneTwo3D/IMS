import { INTEGRATION_OUTBOX_DRAIN_LEASES_MS } from '@/lib/domain/integrations/outbox-leases'
/**
 * PARALLEL-PHASE DRAFT SALES INVOICES: what IMS may put in Xero for a sales order while Xeroom still owns `sales.invoice`.
 *
 * During the transition (owner ruling 2026-11-10) Xeroom keeps generating the real sales invoices and IMS generates DRAFT invoices beside them, so the
 * two can be compared. The ownership map keeps `sales.invoice` with Xeroom, so with the producer hold enforced for Xero every IMS sales invoice is a
 * shadow and nothing is queued. This module is the one place that says what an IMS sales invoice must look like to be queued anyway:
 *
 *   - the explicit admin switch `xero_parallel_draft_sales_invoices_enabled` is ON (default OFF; with it off nothing here applies, byte for byte);
 *   - it is a DRAFT (`_postingMode` is forced to `draft` whatever `xero_sync_sales_invoice` says, so it is never AUTHORISED or SUBMITTED);
 *   - its number is the number the order would have posted under, behind a fixed IMS prefix (owner decision 2026-12-12), so the number-ownership fence
 *     never meets Xeroom's own number and an IMS draft can never replace one of Xeroom's documents;
 *   - it carries the stamp `_parallelDraft`, which every later step reads to keep it out of the order's own invoice state: no payment, no PDF, no
 *     e-mail, no invoice note, no link from the order to the draft, and it does not make the order count as invoiced.
 *
 * Pure: no database, no clock. The switch and the prefix are read by the callers (see parallel-draft-invoice-settings.ts).
 */

/** The store-credit settlement plan key (literal: the owning module imports the database client; a test holds it equal). */
export const STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY = '_storeCreditSettlement'
export const PARALLEL_DRAFT_SWITCH_KEY = 'xero_parallel_draft_sales_invoices_enabled'
export const PARALLEL_DRAFT_PREFIX_KEY = 'xero_parallel_draft_invoice_prefix'
/** The prefixes an operator may choose. None contains a comma or a space (the number-ownership lookup refuses a number it cannot ask about precisely). */
export const PARALLEL_DRAFT_PREFIXES = ['IMS-', 'IMS/', 'IMS_'] as const
export const DEFAULT_PARALLEL_DRAFT_PREFIX = 'IMS-'
/** The payload key of the stamp. Underscore-prefixed like `_postingMode`: read by IMS, never sent to Xero. */
export const PARALLEL_DRAFT_PAYLOAD_KEY = '_parallelDraft'
/** Appended to the posting key of the draft, so it can never be the idempotency key of the real invoice IMS posts after the cut-over. */
export const PARALLEL_DRAFT_KEY_SUFFIX = ':parallel-draft'

export type ParallelDraftStamp = { version: 1; prefix: string; sourceInvoiceNumber: string }

/** On only for the exact string `true` (the reader of every system switch). */
export function parallelDraftSwitchIsOn(value: unknown): boolean {
  return value === 'true'
}

/** The configured prefix when it is one of the allowed ones, else the default. A stored value that is not allowed is never used. */
export function resolveParallelDraftPrefix(value: unknown): string {
  return typeof value === 'string' && (PARALLEL_DRAFT_PREFIXES as readonly string[]).includes(value) ? value : DEFAULT_PARALLEL_DRAFT_PREFIX
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** The stamp of a payload, or null when it carries none or a malformed one. */
export function readParallelDraftStamp(payload: unknown): ParallelDraftStamp | null {
  const stamp = recordOf(recordOf(payload)?.[PARALLEL_DRAFT_PAYLOAD_KEY])
  if (!stamp || stamp.version !== 1 || typeof stamp.prefix !== 'string' || typeof stamp.sourceInvoiceNumber !== 'string') return null
  if (!(PARALLEL_DRAFT_PREFIXES as readonly string[]).includes(stamp.prefix)) return null
  return { version: 1, prefix: stamp.prefix, sourceInvoiceNumber: stamp.sourceInvoiceNumber }
}

/**
 * THE ONE PREDICATE FOR "THIS SYNC ROW IS AN IMS PARALLEL-PHASE DRAFT, NOT THE ORDER'S INVOICE", for every reader of a row (a type-keyed read of an order's sales
 * invoices, the invoicing state, the back-reference and follow-up steps, the cancel check, the reversal pick, the number to record).
 *
 * The stamp alone decides, and it is DURABLE: retention's projection of a posted record and its tombstone of any other invoice row both keep `_parallelDraft`
 * (lib/domain/sales/posted-invoice-tax-codes.ts), so a compacted draft is still a draft. Only the SEND exemption asks for more (see isParallelDraftPayload).
 */
export function isParallelDraftSyncRow(row: { payload?: unknown } | null | undefined): boolean {
  return row != null && readParallelDraftStamp(row.payload) !== null
}

/**
 * The ledger documents an order's own DRAFT rows recorded: the ids a later draft row of the same order may update in place. ONLY stamped draft rows count: a real invoice row's
 * document id (or any other non-draft sibling's) is never in the set, whatever its status.
 */
export function collectOwnDraftDocumentIds(siblings: ReadonlyArray<{ externalTransactionId: string | null; payload?: unknown }>): string[] {
  return siblings.filter((row) => isParallelDraftSyncRow(row)).map((row) => row.externalTransactionId).filter((id): id is string => typeof id === 'string' && id !== '')
}

/**
 * The numbers an order's own DRAFT rows set out to post under (`attemptedInvoiceNumber`), counted ONLY for a row whose post MAY HAVE LANDED, judged by the evidence a SALES_INVOICE row
 * really carries (it has no `remoteAttemptedAt`: only the four money types are stamped with it). The same signals as the retirement sweep and the claim-boundary retirement, EXCEPT the unsent carve-out: a retry was spent (`retryCount` > 0), the row
 * is PROCESSING under a claim older than the drain lease (a worker that died mid-post), or the row carries the number stamp (written under the claim immediately before the request) and
 * was not retired as `abandonedBeforeRemoteCall` (this collector ALONE keeps that carve-out: it reads terminal CANCELLED sibling rows, where the flag is real proof the row never sent;
 * the sweep and the claim boundary read only claimable rows, where a flag is a stale leftover: they ignore it and clear it). `remoteAttemptedAt`, when a row does have one, counts too. A row that never reached the stamp, or that was retired as never sent,
 * proves nothing, so a DRAFT made by hand under the IMS number with the order's Reference is not overwritten. ONLY stamped draft rows count. With the holder's Reference equal to the
 * order's, such a number proves a DRAFT holder is this order's own stray draft; it is never proof on its own.
 */
export function collectOwnDraftAttemptedNumbers(
  siblings: ReadonlyArray<{
    attemptedInvoiceNumber?: string | null; payload?: unknown; remoteAttemptedAt?: Date | null; status?: string | null; processingStartedAt?: Date | null
    retryCount?: number | null; abandonedBeforeRemoteCall?: boolean | null
  }>,
  options: { now?: number; staleClaimMs?: number } = {},
): string[] {
  const now = options.now ?? Date.now()
  const staleClaimMs = options.staleClaimMs ?? INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry
  const numbers = siblings
    .filter((row) => {
      if (!isParallelDraftSyncRow(row)) return false
      const staleClaim = row.status === 'PROCESSING' && row.processingStartedAt != null && row.processingStartedAt.getTime() < now - staleClaimMs
      const stamped = (row.attemptedInvoiceNumber?.trim() ?? '') !== '' && row.abandonedBeforeRemoteCall !== true
      return row.remoteAttemptedAt != null || (row.retryCount ?? 0) > 0 || staleClaim || stamped
    })
    .map((row) => row.attemptedInvoiceNumber?.trim() ?? '')
    .filter((n) => n !== '')
  return [...new Set(numbers)]
}

/**
 * Is this payload an IMS parallel-phase DRAFT sales invoice that may be SENT? All three must hold: the stamp, the draft posting mode, and a number that is the stamped
 * prefix followed by the stamped source number. A payload that says one thing and carries another is not one, and so is never exempted from the hold.
 */
export function isParallelDraftPayload(payload: unknown): boolean {
  const stamp = readParallelDraftStamp(payload)
  const record = recordOf(payload)
  if (!stamp || !record) return false
  return record._postingMode === 'draft'
    && typeof record.invoiceNumber === 'string'
    && record.invoiceNumber === `${stamp.prefix}${stamp.sourceInvoiceNumber}`
}

/**
 * The payload of the draft: the real payload with the posting mode forced to `draft`, the number prefixed, the payment request removed and the stamp added.
 * Null when the payload names no usable number (nothing is invented: the posting then stays what it was, a shadow). Never mutates its input.
 */
export function buildParallelDraftPayload(payload: Record<string, unknown>, prefix: string): Record<string, unknown> | null {
  if (!(PARALLEL_DRAFT_PREFIXES as readonly string[]).includes(prefix)) return null
  if (readParallelDraftStamp(payload) !== null) return null
  const source = typeof payload.invoiceNumber === 'string' ? payload.invoiceNumber.trim() : ''
  if (source === '') return null
  // A draft carries NO payment and NO store-credit settlement: it is a comparison document, not the order's invoice. Dropped: the payment request and every `_payment*` key
  // (the follow-up that would use them is never raised for a draft), and the store-credit plan (applying a refund credit note needs an authorised invoice; a draft that
  // carried the plan would be refused on every attempt). A store-credit order therefore gets a draft at its FULL value, without the credit applied: documented, not an error.
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === '_registerPayment' || key.startsWith('_payment') || key === STORE_CREDIT_SETTLEMENT_PAYLOAD_KEY) continue
    rest[key] = value
  }
  return {
    ...rest,
    _postingMode: 'draft',
    invoiceNumber: `${prefix}${source}`,
    [PARALLEL_DRAFT_PAYLOAD_KEY]: { version: 1, prefix, sourceInvoiceNumber: source } satisfies ParallelDraftStamp,
  }
}

/** The idempotency key a draft is queued under: the real posting's key, kept apart. */
export function parallelDraftIdempotencyKey(key: string | undefined): string | undefined {
  return key === undefined ? undefined : `${key}${PARALLEL_DRAFT_KEY_SUFFIX}`
}
