/**
 * THE SCHEME POSTING TYPE MUST BE A ZERO-RATED, ACTIVE XERO TYPE, AND THE STORED XERO LIST IS WHAT PROVES IT.
 *
 * The EU IOSS/VOEC/DDP treatment sends a scheme order's goods, shipping and discount on the scheme's zero-rated type and checks that the invoice then totals the order, which is only true if that type adds no tax.
 * Two callers ask the same question of the same proof (`readStoredXeroList`, the list the hourly drift job stores for the organisation connected now, stamped and digested):
 *   - the treatment, when it builds the payload (`storedSchemePostingTypeProblem`);
 *   - the Xero poster, immediately before a payload carrying the treatment marker is sent (`euSchemePostingRefusal`), because a queued payload can wait and the type can change in Xero meanwhile.
 * A list that cannot be proven (no organisation, missing, stale, unreadable) proves nothing, so it refuses: nothing is guessed.
 */
import { db } from '@/lib/db'
import { schemePostingTypeProblem, EU_VAT_TREATMENT_PAYLOAD_KEY } from '@/lib/domain/accounting/eu-vat-treatment'
import { readStoredXeroList, type Client } from '@/lib/tax/purchase-tax-import'
import { regimePolicyProblem } from '@/lib/domain/accounting/eu-vat-regime-policy'
import { REGIME_POLICY_BLOCKED_REFUSAL } from '@/lib/connectors/woocommerce/sync/regime-policy-hold'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { isSchemeMarker, isTreatedMarker, readImportedInvoiceEvidence, readImportedInvoiceStamp, treatmentMarkerOf, type EvidenceReader } from '@/lib/domain/sales/imported-order-invoice-evidence'
import { hasImportedWooLink } from '@/lib/domain/sales/imported-woo-link'
import { destinationRefusal, STAMPED_DESTINATION_SELECT, storedDestinationFacts } from '@/lib/domain/sales/stamped-order-treatment'
import type { BeforeRemoteWrite } from './invoices'

/** Why the type cannot be posted on, and what that rests on: no usable stored list, a current list that does not hold the type, a list that shows it unfit, or a posting that names no type. */
type SchemeTypeProblem = { problem: string; basis: 'list-unusable' | 'not-listed' | 'unfit' | 'unnamed' }

async function storedSchemeTypeCheck(taxType: string, now: Date, client: Client): Promise<SchemeTypeProblem | null> {
  const token = await client.accountingToken.findUnique({ where: { connector: 'xero' }, select: { tenantId: true } })
  const read = await readStoredXeroList(client, now, token?.tenantId ?? null)
  if (!read.ok) return { problem: `the scheme posting type ${taxType} cannot be shown to be zero-rated because the stored Xero tax-rate list cannot be relied on (${read.refusal.code}: ${read.refusal.detail})`, basis: 'list-unusable' }
  const problem = schemePostingTypeProblem(read.list.rows, taxType)
  return problem === null ? null : { problem, basis: read.list.rows.some((r) => r.taxType === taxType.trim()) ? 'unfit' : 'not-listed' }
}

/** Null when `taxType` is shown to be a known, ACTIVE, revenue, exactly 0% type by the proven stored list; otherwise the reason. */
export async function storedSchemePostingTypeProblem(taxType: string, now: Date = new Date(), client: Client = db as unknown as Client): Promise<string | null> {
  return (await storedSchemeTypeCheck(taxType, now, client))?.problem ?? null
}

/** The way out where the stored list proves nothing: there is no button that reads it, so the hourly job is what staff wait for. Changing the type in Xero would not help. */
const WAIT_FOR_THE_LIST = 'The stored list is refreshed hourly by the job Xero Tax Rate Drift Detection (Settings, System, Scheduler). Wait for its next run, with Xero connected and the job on, then retry this row on /sync.'
/**
 * THE WAY OUT WHERE THE TYPE ITSELF IS WRONG. A queued posting keeps the type it was built with (its marker and its lines) and a retry sends the same row, so correcting the IMS rate changes nothing for it:
 * a new posting or a person has to carry it. Build again is named only for the look before a create: it is offered for a failed invoice row with no invoice number recorded on it (invoice-rebuild-rule.ts),
 * the look before the request runs after that number is recorded, and an update or a credit note is never built again.
 */
type ByHand = 'create' | 'create-at-socket' | 'update' | 'credit-note' | 'parallel-draft'
const BY_HAND: Record<Exclude<ByHand, 'parallel-draft'>, string> = {
  create: 'check Xero for the invoice and, only if it is not there, use Build again where this row offers it, or post the invoice by hand in Xero and record it on this row with the settle action on /sync.',
  'create-at-socket': 'check Xero for the invoice and, only if it is not there, post the invoice by hand in Xero and record it on this row with the settle action on /sync.',
  update: 'make the change by hand in Xero and record it on this row with the settle action on /sync.',
  'credit-note': 'check Xero for the credit note and, only if it is not there, post the credit note by hand in Xero and record it on this row with the settle action on /sync.',
}
/** A parallel-phase draft is a comparison document, so nothing is asked to be posted for it. */
const DRAFT_ONLY = "this is a comparison draft only (Xeroom's invoice is the real one), so nothing needs to be posted by hand."
const wrongType = (byHand: ByHand) => (byHand === 'parallel-draft'
  ? `correct the type on the IMS tax rate; ${DRAFT_ONLY}`
  : `this posting keeps the type it was built with, so retrying it cannot succeed: correct the type on the IMS tax rate, then ${BY_HAND[byHand]}`)

/** The closing advice of a type refusal: what works in each case the refusal can be in. */
function typeAdvice(basis: SchemeTypeProblem['basis'], byHand: ByHand): string {
  if (basis === 'list-unusable') return WAIT_FOR_THE_LIST
  // The list is current and does not hold the type: it may be newer than the list, or it may never come.
  if (basis === 'not-listed') return `${WAIT_FOR_THE_LIST} The list is current and does not hold this type, so also check the scheme posting type on the IMS tax rate: waiting does not help with a mistyped or removed type. Where the type itself is wrong: ${wrongType(byHand)}`
  if (basis === 'unfit') return `Where the type on the IMS tax rate is the right one, the fix is in Xero. Make the tax type active and zero-rated in Xero, wait for the next hourly refresh of the stored list, then retry this row on /sync. Where the type itself is wrong: ${wrongType(byHand)}`
  return byHand === 'parallel-draft'
    ? `Set the scheme posting type on the IMS tax rate; ${DRAFT_ONLY}`
    : `This posting was built without a scheme posting type, so retrying it cannot succeed: set it on the IMS tax rate, then ${BY_HAND[byHand]}`
}

/**
 * The REVERSE-CHARGE SALES TAX TYPE (the code a reverse-charge line posts on instead of its taxable code) must be a known, ACTIVE, revenue, exactly 0% Xero type, proven by the stored list: a taxable code there would let Xero add VAT the reconciliation models at 0%,
 * the outcome the setting exists to prevent. Null when proven; otherwise the reason, in the setting's own words.
 */
export async function storedReverseChargeSalesTypeProblem(taxType: string, now: Date = new Date(), client: Client = db as unknown as Client): Promise<string | null> {
  const problem = await storedSchemePostingTypeProblem(taxType, now, client)
  return problem === null ? null : problem.replace(/the scheme posting type/g, 'the reverse-charge sales tax type')
}

/**
 * The same proof for the SAVE of the setting, which also says WHY it failed: `listNotCurrent` is true when the stored list cannot prove anything about this code (missing, stale or unreadable, or the code is not in it: the stored list refreshes hourly, while the
 * dropdown the operator chose from is read live from Xero), so the right advice is to wait for the next refresh, not to choose another code. `connectionProblem` says when the list cannot serve the connected organisation: 'not_connected' (connect Xero) or 'other_organisation' (the list is for another organisation; the hourly refresh stores the connected one's). False when the list is current and shows the code is not zero-rated, active revenue.
 */
export async function storedReverseChargeSalesTypeCheck(taxType: string, now: Date = new Date(), client: Client = db as unknown as Client): Promise<{ problem: string; listNotCurrent: boolean; connectionProblem: 'not_connected' | 'other_organisation' | null } | null> {
  const token = await client.accountingToken.findUnique({ where: { connector: 'xero' }, select: { tenantId: true } })
  const read = await readStoredXeroList(client, now, token?.tenantId ?? null)
  const reword = (text: string) => text.replace(/the scheme posting type/g, 'the reverse-charge sales tax type')
  if (!read.ok) return { problem: reword(`the scheme posting type ${taxType} cannot be shown to be zero-rated because the stored Xero tax-rate list cannot be relied on (${read.refusal.code}: ${read.refusal.detail})`), listNotCurrent: true, connectionProblem: read.refusal.code === 'XERO_NOT_CONNECTED' ? 'not_connected' : read.refusal.code === 'XERO_LIST_WRONG_ORGANISATION' ? 'other_organisation' : null }
  const problem = schemePostingTypeProblem(read.list.rows, taxType)
  if (problem === null) return null
  return { problem: reword(problem), listNotCurrent: !read.list.rows.some((r) => r.taxType === taxType.trim()), connectionProblem: null }
}

/**
 * What the operator is told when a queued sales-invoice UPDATE was decided under regime settings that differ from the ones in force. The invoice is already in Xero, so there is nothing held to rebuild: a re-import only reconciles HELD invoices (it does not retry or rebuild a queued
 * update), and an update is never superseded or rebuilt in place. The two ways out that work are the ones the credit note and the account-change refusals name: restore the setting and retry the row, or correct the invoice by hand in Xero and record it on the row.
 * `beforeTheSocket` is the pre-socket variant: this attempt's dispatch marker is already minted, so the row is not provably unsent.
 */
export const SALES_INVOICE_UPDATE_POLICY_REFUSAL = (invoiceNumber: string, problem: string, beforeTheSocket = false): string =>
  withLedgerCheck(`NOTHING WAS SENT. The update of sales invoice ${invoiceNumber} was refused${beforeTheSocket ? ' immediately before it left' : ''}: ${problem}. The invoice is already in Xero, so IMS does not build it again. An earlier attempt on this row may have reached Xero before its response was lost, so check Xero for the current version of invoice ${invoiceNumber} first and compare it with this update. If this update already landed there, record it on this row with the settle action on /sync. Otherwise either restore the previous EU VAT settings (Settings > Accounting) and retry this row on /sync, or make the change by hand in Xero (edit the invoice, or credit it with a credit note and raise a replacement) and record it on this row with the settle action on /sync.`)

/**
 * The scheme posting-type refusal of a queued sales-invoice UPDATE. This gate can run after an earlier update already reached Xero and its response was lost, so the instruction is: check the invoice's current version in Xero first; if this update already landed, record it on the row
 * with the settle action; otherwise fix the type and retry the row. (A re-import does not retry an update.)
 */
export const SALES_INVOICE_UPDATE_TYPE_REFUSAL = (invoiceNumber: string, problem: string, beforeTheSocket = false, basis: SchemeTypeProblem['basis'] = 'unfit'): string =>
  withLedgerCheck(`NOTHING WAS SENT. The update of sales invoice ${invoiceNumber} was refused${beforeTheSocket ? ' immediately before it left' : ''}: ${problem}. The update was built for an IOSS, VOEC or DDP order on a zero-rated type and would not total the order on any other. Check Xero for the current version of invoice ${invoiceNumber} first. If this update already landed there, record it on this row with the settle action on /sync. Otherwise: ${typeAdvice(basis, 'update')}`)

/**
 * The poster's last look. `payload` is a queued sales-invoice payload; only one carrying the treatment marker for a scheme order is judged (every other payload returns null and is posted as before).
 * Returns the operator-facing refusal, or null to proceed.
 */
export async function euSchemePostingRefusal(payload: Record<string, unknown>, now: Date = new Date(), kind: 'create' | 'update' = 'create'): Promise<string | null> {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY]
  if (typeof marker !== 'object' || marker === null) return null
  const m = marker as { applied?: unknown; route?: unknown; schemePostingTaxType?: unknown; regimePolicy?: unknown }
  if (m.applied !== true) return null
  // A treated payload was decided under the regime settings recorded on it (the mode, the gift-card cut-in, the IOSS and DDP accounts). If they differ now, or none were recorded, the decision is not the one in force: nothing is sent and the order is re-imported.
  const policyProblem = await regimePolicyProblem(m.regimePolicy)
  if (policyProblem !== null) {
    const number = String(payload.invoiceNumber ?? '(no number)')
    if (kind === 'update') return SALES_INVOICE_UPDATE_POLICY_REFUSAL(number, policyProblem)
    // A create that was not parked as a held invoice (an order that was not imported from WooCommerce, which has nothing to import again): no re-import is named.
    return withLedgerCheck(`NOTHING WAS SENT. Sales invoice ${number} was refused: ${policyProblem}. It was not moved back to a held invoice, so IMS does not rebuild it by itself. Either restore the previous EU VAT settings and retry this row on /sync; or, where this row offers Build again, use it; or post the invoice by hand in Xero and record it on this row with the settle action on /sync. This row is refused, not posted.`)
  }
  if (m.route !== 'scheme') return null
  const type = typeof m.schemePostingTaxType === 'string' ? m.schemePostingTaxType.trim() : ''
  const found = type === '' ? NO_TYPE_NAMED : await storedSchemeTypeCheck(type, now, db as unknown as Client)
  if (found === null) return null
  const { problem, basis } = found
  if (kind === 'update') return SALES_INVOICE_UPDATE_TYPE_REFUSAL(String(payload.invoiceNumber ?? '(no number)'), problem, false, basis)
  return withLedgerCheck(`NOTHING WAS SENT. Sales invoice ${String(payload.invoiceNumber ?? '(no number)')} was refused: ${problem}. The invoice was built for an IOSS, VOEC or DDP order on a zero-rated type and would not total the order on any other. ${typeAdvice(basis, isParallelDraftSyncRow({ payload }) ? 'parallel-draft' : 'create')}`)
}

/** What the operator is told when a queued credit note's regime settings changed since it was prepared. A credit note is never superseded or rebuilt in place (its row may already have been claimed, and a claimed row is never provably unsent), so the two ways out are the ones that work: restore the setting, or post it by hand. */
export const CREDIT_NOTE_POLICY_REFUSAL = (creditNoteNumber: string, problem: string): string =>
  withLedgerCheck(`NOTHING WAS SENT. Credit note ${creditNoteNumber} was refused: ${problem}. The credit note was built under the previous settings and an earlier attempt on this row may already have created it in Xero, so IMS does not rebuild it. Check Xero for credit note ${creditNoteNumber} first. If it is there, record it on this row with the settle action on /sync. If it is not, either restore the previous EU VAT settings (Settings > Accounting) and retry this row on /sync, or post the credit note by hand in Xero and record it on this row with the settle action on /sync.`)

/** A document with nothing on a scheme type: at least one gift card, every line on No VAT as a gift card or an untaxed fee, and no shipping or discount beside them. */
function hasNoSchemeTypedLine(payload: Record<string, unknown>): boolean {
  const lines = payload.lines
  if (!Array.isArray(lines) || lines.length === 0) return false
  if (Number(payload.shippingAmount ?? 0) !== 0 || Number(payload.discountAmount ?? 0) !== 0 || payload.discountParts !== undefined) return false
  const rows = lines as Array<{ taxType?: unknown; noTaxKind?: unknown } | null>
  return rows.every((line) => line?.taxType === 'NONE' && (line.noTaxKind === 'gift-card-no-tax' || line.noTaxKind === 'fee-no-tax')) && rows.some((line) => line?.noTaxKind === 'gift-card-no-tax')
}

/** The scheme posting-type proof of a treated credit note. A marker that says null is accepted only where no line is on a scheme type (`hasNoSchemeTypedLine`), so there is none to prove. Any other missing type is refused. */
async function creditNoteTypeProblem(payload: Record<string, unknown>, recorded: unknown, now: Date = new Date()): Promise<SchemeTypeProblem | null> {
  if (recorded === null && hasNoSchemeTypedLine(payload)) return null
  const type = typeof recorded === 'string' ? recorded.trim() : ''
  return type === '' ? NO_TYPE_NAMED : storedSchemeTypeCheck(type, now, db as unknown as Client)
}

/** The credit note's last look before the claim is re-taken: a payload carrying the credit-note treatment marker is judged on the recorded regime policy and the stored Xero proof of its zero-rated type. Every other payload returns null and is posted as before. */
export async function euCreditNoteSchemePostingRefusal(payload: Record<string, unknown>, now: Date = new Date()): Promise<string | null> {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY]
  if (typeof marker !== 'object' || marker === null) return null
  const m = marker as { applied?: unknown; document?: unknown; route?: unknown; schemePostingTaxType?: unknown; regimePolicy?: unknown }
  if (m.applied !== true || m.document !== 'credit-note') return null
  const number = String(payload.creditNoteNumber ?? '(no number)')
  const policyProblem = await regimePolicyProblem(m.regimePolicy)
  if (policyProblem !== null) return CREDIT_NOTE_POLICY_REFUSAL(number, policyProblem)
  const found = await creditNoteTypeProblem(payload, m.schemePostingTaxType, now)
  if (found === null) return null
  return withLedgerCheck(`NOTHING WAS SENT. Credit note ${number} was refused: ${found.problem}. The credit note was built for an IOSS, VOEC or DDP order on a zero-rated type and would not total the refund on any other. Check Xero for credit note ${number} first. ${typeAdvice(found.basis, 'credit-note')}`)
}

/** The scheme posting-type proof of a treated scheme payload (the stored Xero list, read now); null for every other payload or when the type is proven zero-rated and active. */
async function schemeTypeProblem(payload: Record<string, unknown>, now: Date = new Date()): Promise<SchemeTypeProblem | null> {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown; route?: unknown; schemePostingTaxType?: unknown } | null | undefined
  if (typeof marker !== 'object' || marker === null || marker.applied !== true || marker.route !== 'scheme') return null
  const type = typeof marker.schemePostingTaxType === 'string' ? marker.schemePostingTaxType.trim() : ''
  return type === '' ? NO_TYPE_NAMED : storedSchemeTypeCheck(type, now, db as unknown as Client)
}

/**
 * THE FINAL CHECK BEFORE THE SOCKET: the scheme posting-type proof, then the recorded regime policy, in ONE function so the order is structural. It is the LAST thing the pre-socket authorization (`beforePost`, the callback the HTTP client runs as its final statement before
 * the request leaves) does, after the number fence on a create: the early check (`euSchemePostingRefusal`, with the supersede-and-park beside it) runs before the number lookup, the payload preparation and the remote-write fence, and the stored Xero list or a setting can change in
 * that time. The policy compare is the last awaited step, and the function returns straight after it: nothing is awaited between the compare and the return.
 * It only ever REFUSES, never supersedes: this attempt's dispatch marker has been minted by now, so the row is not provably unsent and the refusal says to check Xero first. What changes after this, while the request is on the wire, cannot be checked by anything.
 */
export function finalSchemeAndPolicyCheck(payload: Record<string, unknown>, kind: 'create' | 'update'): BeforeRemoteWrite {
  // A credit note carries the same marker with `document: 'credit-note'` and is judged by the same two proofs in the same order, with its own words (see `finalCreditNoteSchemeAndPolicyCheck`).
  if ((payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { document?: unknown } | null | undefined)?.document === 'credit-note') return finalCreditNoteSchemeAndPolicyCheck(payload)
  return async () => {
    const number = String(payload.invoiceNumber ?? '(no number)')
    const typeProblem = await schemeTypeProblem(payload)
    if (typeProblem !== null) {
      const { problem, basis } = typeProblem
      if (kind === 'update') return { ok: false, error: SALES_INVOICE_UPDATE_TYPE_REFUSAL(number, problem, true, basis) }
      return { ok: false, error: withLedgerCheck(`NOTHING WAS SENT. Sales invoice ${number} was refused immediately before it left: ${problem}. The invoice was built for an IOSS, VOEC or DDP order on a zero-rated type and would not total the order on any other. The dispatch for this row was already recorded, so check Xero for invoice ${number} first. If it is not there: ${typeAdvice(basis, isParallelDraftSyncRow({ payload }) ? 'parallel-draft' : 'create-at-socket')}`) }
    }
    const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown; regimePolicy?: unknown } | null | undefined
    if (typeof marker !== 'object' || marker === null || marker.applied !== true) return { ok: true }
    const policyProblem = await regimePolicyProblem(marker.regimePolicy)
    return policyProblem === null
      ? { ok: true }
      : { ok: false, error: kind === 'create'
        ? REGIME_POLICY_BLOCKED_REFUSAL(number, policyProblem)
        : SALES_INVOICE_UPDATE_POLICY_REFUSAL(number, policyProblem, true) }
  }
}

/** The pre-socket authorization of a sales-invoice post: the number fence FIRST (a create; its transaction can take time), then the final scheme and policy check, last. An update has no number fence. */
export function composeFinalBeforePost(numberFence: BeforeRemoteWrite | null, payload: Record<string, unknown>, kind: 'create' | 'update'): BeforeRemoteWrite {
  const last = finalSchemeAndPolicyCheck(payload, kind)
  return async (request) => {
    if (numberFence !== null) {
      const fenced = await numberFence(request)
      if (!fenced.ok) return fenced
    }
    return last(request)
  }
}

/**
 * THE CREDIT NOTE'S FINAL CHECK BEFORE THE SOCKET, the same shape as `finalSchemeAndPolicyCheck`: the scheme posting-type proof, then the recorded regime policy, the policy compare the LAST awaited step. It is handed to `pushCreditNote` as `beforePost` and runs as the last statement before the request
 * leaves, after the early check (`euCreditNoteSchemePostingRefusal`) and the claim fence, because a setting or the stored Xero list can change in the time between. It only ever REFUSES: this attempt holds a claim, so the row is not provably unsent, and the refusal says to check Xero first.
 * Only a payload carrying the credit-note treatment marker is judged; every other credit note passes unchanged.
 */
export function finalCreditNoteSchemeAndPolicyCheck(payload: Record<string, unknown>): BeforeRemoteWrite {
  return async () => {
    const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown; document?: unknown; route?: unknown; schemePostingTaxType?: unknown; regimePolicy?: unknown } | null | undefined
    if (typeof marker !== 'object' || marker === null || marker.applied !== true || marker.document !== 'credit-note') return { ok: true }
    const number = String(payload.creditNoteNumber ?? '(no number)')
    const found = await creditNoteTypeProblem(payload, marker.schemePostingTaxType)
    if (found !== null) {
      return { ok: false, error: withLedgerCheck(`NOTHING WAS SENT. Credit note ${number} was refused immediately before it left: ${found.problem}. The credit note was built for an IOSS, VOEC or DDP order on a zero-rated type and would not total the refund on any other. Check Xero for credit note ${number} first. ${typeAdvice(found.basis, 'credit-note')}`) }
    }
    const policyProblem = await regimePolicyProblem(marker.regimePolicy)
    return policyProblem === null ? { ok: true } : { ok: false, error: CREDIT_NOTE_POLICY_REFUSAL(number, policyProblem) }
  }
}

/**
 * The pre-socket authorization of a credit-note post: the composed final check for a payload carrying the credit-note treatment marker, and NOTHING (undefined) for every other credit note, so a credit note the treatment did not touch is posted through exactly the path it always was.
 * It goes through `composeFinalBeforePost` like the invoice create, so the final check is structurally the last statement before the request.
 */
export function creditNoteBeforePost(payload: Record<string, unknown>): BeforeRemoteWrite | undefined {
  const marker = payload[EU_VAT_TREATMENT_PAYLOAD_KEY] as { applied?: unknown; document?: unknown } | null | undefined
  if (typeof marker !== 'object' || marker === null || marker.applied !== true || marker.document !== 'credit-note') return undefined
  return composeFinalBeforePost(null, payload, 'create')
}

const NO_TYPE_NAMED: SchemeTypeProblem = { problem: 'the treatment marker names no scheme posting type', basis: 'unnamed' }

/**
 * THE DELIVERY COUNTRY, JUDGED AGAIN BY THE POSTER. A queued sales invoice can wait, and the addresses of the order can be edited meanwhile: an order made here
 * (stamped, with no imported WooCommerce link) is not invoiced or updated for a country it was not sold for, whatever its route. Read from the order as stored
 * now, by the rule the invoice was built under (`destinationRefusal`). Returns the refusal, or null to proceed. The caller skips parallel-phase drafts.
 */
export async function movedDestinationPostingRefusal(
  client: Pick<typeof db, 'salesOrder'>,
  input: { orderId: string; payload: Record<string, unknown>; kind: 'create' | 'update' },
): Promise<string | null> {
  const order = await client.salesOrder.findUnique({ where: { id: input.orderId }, select: STAMPED_DESTINATION_SELECT })
  const facts = order === null ? null : storedDestinationFacts(order)
  const refusal = facts === null ? null : destinationRefusal(facts)
  if (refusal === null) return null
  const number = String(input.payload.invoiceNumber ?? '(no number)')
  const what = input.kind === 'create' ? `Sales invoice ${number}` : `The update of sales invoice ${number}`
  if (refusal.back !== null && !facts!.delivered) {
    return `NOTHING WAS SENT. ${what} was refused: ${refusal.fact}. Set the delivery country back to ${refusal.back} (Edit addresses & notes on the order), then retry this row on /sync.`
  }
  return input.kind === 'create'
    ? withLedgerCheck(`NOTHING WAS SENT. ${what} was refused: ${refusal.reason}. Post the invoice by hand in Xero, then record it on this row with the settle action on /sync.`)
    : withLedgerCheck(`NOTHING WAS SENT. ${what} was refused: ${refusal.reason}. Correct the invoice by hand in Xero, then record it on this row with the settle action on /sync.`)
}

/**
 * THE POSTER'S OTHER HALF: a sales-invoice payload that SHOULD carry an EU VAT treatment and does not (built before the builder kept it, or by a path that does not treat) would book the collected VAT as ordinary VAT.
 *   create: the order is stamped with a regime and the payload has no scheme marker. Every stamped create the importer queues carries one.
 *   update: the order is stamped with a regime, or the invoice's original create was treated, and this update does not match. An invoice IMS did not post is not judged, as the builder does not treat it.
 * Returns the operator-facing refusal, or null to proceed. The caller skips parallel-phase drafts. The evidence is write-once, so there is no pre-socket repeat.
 */
export async function missingSchemeTreatmentRefusal(
  client: EvidenceReader,
  input: { orderId: string; payload: Record<string, unknown>; kind: 'create' | 'update' },
): Promise<string | null> {
  const marker = treatmentMarkerOf(input.payload)
  if (isSchemeMarker(marker)) return null
  const number = String(input.payload.invoiceNumber ?? '(no number)')
  if (input.kind === 'create') {
    if (await readImportedInvoiceStamp(client, input.orderId) === null) return null
    // A stamped order with no imported link is a webshop order, the one whose invoice can be built again (invoice-rebuild-rule.ts).
    const order = await client.salesOrder.findUnique({ where: { id: input.orderId }, select: { shoppingLinks: { select: { connector: true, handLinked: true } } } })
    const refused = `NOTHING WAS SENT. Sales invoice ${number} was refused: the order was sold under an EU VAT treatment, but this invoice does not carry it and would book the VAT as ordinary VAT.`
    return hasImportedWooLink(order?.shoppingLinks)
      ? withLedgerCheck(`${refused} Post the invoice by hand in Xero, then record it on this row with the settle action on /sync.`)
      : withLedgerCheck(`${refused} Once this row shows Failed, use Build again on it to build the invoice from the order; or, where the row does not offer it, post the invoice by hand in Xero and record it on this row with the settle action on /sync.`)
  }
  const accountingInvoiceId = typeof input.payload.accountingInvoiceId === 'string' ? input.payload.accountingInvoiceId : ''
  if (accountingInvoiceId === '') return null
  const { stamp, original, unlinkedScheme } = await readImportedInvoiceEvidence(client, input.orderId, accountingInvoiceId)
  const refuse = stamp !== null
    ? original !== null || unlinkedScheme
    : (unlinkedScheme || isTreatedMarker(treatmentMarkerOf(original))) && !isTreatedMarker(marker)
  if (!refuse) return null
  return withLedgerCheck(`NOTHING WAS SENT. The update of sales invoice ${number} was refused: the order was sold under an EU VAT treatment, but this update does not carry it and would book the VAT as ordinary VAT. Save the order again in IMS to build a new update, or correct the invoice by hand in Xero, then record it on this row with the settle action on /sync.`)
}
