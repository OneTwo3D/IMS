/**
 * THE EU IOSS / VOEC / DDP TREATMENT OF A SALES CREDIT NOTE: the part that touches the database. `treatCreditNotePayload` is called by the refund hand-off (`queueRefundAccountingActions`, app/actions/sales.ts) with the credit-note payload
 * it has just built and BEFORE the payload is queued. Every credit note reaches it: a storefront refund, an operator-recorded refund, the whole-order reversal the payment poller raises on a chargeback (the cancellation case), and an accounting retry
 * of any of them all go through that one hand-off.
 *
 *   1. The Sales Invoices switch is asked FIRST (the same verdict the invoice treatment asks, of the same chart connector). Off, or not Xero: `skipped`, and NOTHING is read, so the payload is exactly what it was.
 *   2. The order's write-once regime stamp is READ, never decided again. Unstamped and sold on a scheme rate: REFUSED (`noStampRefusal`). Stamped outside the scheme, or unstamped and not a scheme order: `skipped`, untouched.
 *   3. The regime settings are read ONCE (the mode, the gift-card cut-in, the base currency; the accounts come from the settings the caller already read for the same payload) and recorded on the payload as the policy the decision was made under, for the poster's
 *      two re-checks (the early refusal and the final pre-socket check, lib/connectors/xero/scheme-posting-check.ts).
 *   4. The refund's figures come from the refund's own rows: the net of its lines, the snapshotted posting type of each line, the refund's stated gross (a storefront refund) and, for a whole-order reversal, the order's collected VAT.
 *   5. The pure `applyEuVatCreditNoteTreatment` builds the lines.
 */
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { toDecimal } from '@/lib/domain/math/decimal'
import { LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import { regimePolicyOf, type RegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import { readEuVatRegimeMode, readGiftCardFlagCutIn } from '@/lib/connectors/woocommerce/sync/eu-vat-facts'
import type { GiftCardCutIn } from '@/lib/domain/accounting/eu-vat-settings'
import { predictedUntaxedTotal, storedLineKindOf } from '@/lib/domain/accounting/eu-vat-treatment'
import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'
import type { AccountingEnqueueOutcome } from '@/lib/accounting'
import { invoicedGiftCardVerdict } from '@/lib/domain/sales/invoiced-gift-card-lines'
import { readImportedInvoiceEvidence } from '@/lib/domain/sales/imported-order-invoice-evidence'
import { unstampedOrderIsScheme } from '@/lib/domain/sales/eu-vat-scheme-evidence'
import { decideRefund182Hold } from '@/lib/domain/sales/refund-182-hold'
import { priorRefundedTax } from '@/lib/domain/sales/refund-182-prior-tax'
import { applyEuVatCreditNoteTreatment, creditNoteTypedPositions, eas182RefundFigures, persistedSchemeUntreatableRefusal, refund182HeldRefusal, noFrozenBasisRefusal, noInvoicedTypeRefusal, noStampRefusal, unmatchedGiftCardRefusal, refundTaxAndTotal, reversalNotProvenRefusal, wholeOrderReversalFigures, invoiceToReverse, reversalAccountsDifference, EU_VAT_TREATMENT_PAYLOAD_KEY, type CreditNoteLineKind, type EuVatCreditNotePlan } from '@/lib/domain/accounting/eu-vat-credit-note'
import { storedSchemePostingTypeProblem } from '@/lib/connectors/xero/scheme-posting-check'

export type EuVatCreditNoteAccounts = { ioss: string | null; ddp: string | null; fee: string | null; rounding: string | null }

export type TreatedCreditNoteOutcome =
  /** Nothing was read or written for the treatment (the switch is off, or the connector is not Xero), or the order is not on a scheme and the payload is exactly as built. */
  | { kind: 'skipped'; why: 'switch_off' | 'not_scheme' }
  /** A rate-182 credit note held for review: its REFUSED row (never sent) is what `outcome` reports on (queued, or not: then nothing was stamped or counted and the obligation stays unmet). The hand-off accounts the obligation with it and queues nothing more. */
  | { kind: 'held'; outcome: AccountingEnqueueOutcome }
  /** A rate-182 hold could not be applied: the refund's credit-note row is already queued SENDABLE (or posted). Nothing was stamped or counted and that row is untouched; `outcome` is the enqueue's answer for the obligation ledger. */
  | { kind: 'hold_conflict'; outcome: AccountingEnqueueOutcome }
  /** The posting was already marked handled by hand, so the held row's enqueue wrote nothing (the answer is queued): no stamp, no count, nothing to hold. `outcome` settles the obligation. */
  | { kind: 'hold_handled'; outcome: AccountingEnqueueOutcome }
  | { kind: 'treated'; payload: Record<string, unknown>; regimePolicy: RegimePolicy }
  /** The credit note cannot be raised as it is: the reason is the operator-facing sentence. */
  | { kind: 'refused'; reason: string; /** `hand_post`: nothing a retry can change, so the hand-off queues a REFUSED row for the operator to settle by hand; any other refusal is cleared by fixing its cause and retrying. */ code?: 'hand_post' }

const DESTINATION_LABEL = { IOSS: 'IOSS VAT refunded', VOEC: 'VOEC VAT refunded', DDP: 'DDP import VAT refunded' } as const

type PayloadLine = { description?: string; quantity: number; unitAmount: number; accountCode: string; taxType?: string; [key: string]: unknown }

export async function treatCreditNotePayload(params: {
  refundId: string
  orderId: string
  /** The credit note payload as `queueRefundAccountingActions` built it. Its lines are the refund's lines, in order. */
  payload: Record<string, unknown>
  /** The refund line id behind each payload line, aligned with `payload.lines`. */
  refundLineIds: readonly string[]
  /** The accounting connector whose chart the payload's account codes came from. */
  connector: string | null
  /** The account settings the caller read ONCE for this payload. */
  accounts: EuVatCreditNoteAccounts
  now: Date
  /** Enqueues the REFUSED credit-note row (never sent) carrying `reason`, exactly as the hand-off queues any refused row (same idempotency key and chart pin). The hold uses it so that no stamp or count exists without the row. */
  enqueueHeldRow: (reason: string) => Promise<AccountingEnqueueOutcome>
}): Promise<TreatedCreditNoteOutcome> {
  // A HELD DECISION IS PERMANENT, so it is asked BEFORE the switch: a refund already held for review is held again whatever the Sales Invoices switch says now, and never becomes a sendable credit note by a switch being turned off. (One read of the refund; nothing else is read or written when the switch is off and the refund was never held.)
  const prior = await db.salesOrderRefund.findUnique({ where: { id: params.refundId }, select: { eas182HeldAt: true, schemeTreatedAt: true, creditNoteNumber: true, statedGrossForeign: true, eas182StatedTaxForeign: true, lines: { select: { postingTaxType: true, schemeTaxRateValue: true } }, order: { select: { euVatLineAccount: true } } } })
  if (prior !== null && prior.eas182HeldAt !== null) {
    const heldNumber = String(prior.creditNoteNumber ?? params.payload.creditNoteNumber ?? '(no number)')
    const currency = String(params.payload.currency ?? '')
    const decision = await decideRefund182Hold(params.refundId, async (place) => params.enqueueHeldRow(refund182HeldRefusal({
      creditNoteNumber: heldNumber, heldNumber: place.heldNumber, threshold: place.threshold ?? place.heldNumber, vatAccount: (prior.order.euVatLineAccount ?? '').trim() || 'the stamped VAT account',
      vatAmount: prior.eas182StatedTaxForeign === null ? 'the refund\'s VAT' : toDecimal(prior.eas182StatedTaxForeign).toString(), refundTotal: prior.statedGrossForeign === null ? 'the refund amount' : toDecimal(prior.statedGrossForeign).toString(), currency,
    })))
    if ('handledByHand' in decision) return { kind: 'hold_handled', outcome: decision.outcome }
    if ('conflict' in decision) { await recordHoldConflict(params.orderId, params.refundId, heldNumber); return { kind: 'hold_conflict', outcome: decision.outcome } }
    if (decision.held) return { kind: 'held', outcome: decision.queued || !decision.rowMissing ? decision.outcome : unmetOutcome(decision.outcome) }
  }

  // A PERSISTED CREATION-TIME DECISION OUTRANKS THE SWITCH. `scheme_treated_at` records it EXPLICITLY (set by the refund writer whenever a refund is created under the scheme path, even when no pricing field could be filled); the snapshot fields below are the evidence for refunds created BEFORE that column existed.
  // RESIDUAL: such an older refund whose fields are ALL null (an older stamp without a type, an unpriceable rate) carries no evidence and is still skipped on a switch-off. None that matter exist (production is reinstalled fresh; stage's Xero is held). The refund writer snapshots the scheme treatment (a line's posting type or frozen rate, the stated gross, the rate-182 stated tax) ONLY while the Sales Invoices switch is on and the order is on a scheme, so the presence of any of them means this refund
  // was created under the scheme treatment. A switch turned off since then must not let it be queued as an ordinary credit note under the original tax identity (which would add VAT in Xero and bypass the rate-182 bound and hold): it is treated on the stamped regime, or, when that cannot be done, refused as a settle-by-hand row. Never skipped.
  const persistedScheme = prior !== null && (prior.schemeTreatedAt !== null || prior.eas182StatedTaxForeign !== null || prior.statedGrossForeign !== null || prior.lines.some((line) => (line.postingTaxType ?? '').trim() !== '' || line.schemeTaxRateValue !== null))
  const persistedNumber = String(prior?.creditNoteNumber ?? params.payload.creditNoteNumber ?? '(no number)')

  // THE SWITCH, ASKED FIRST (the Sales Invoices switch, the one the invoice treatment asks): off means nothing here runs, for a refund that was not created under the scheme treatment.
  const { isAccountingSyncTypeEnabledFor } = await import('@/lib/accounting')
  const switchOn = params.connector === 'xero' && (await isAccountingSyncTypeEnabledFor(params.connector, 'SALES_INVOICE'))
  if (!switchOn && !persistedScheme) return { kind: 'skipped', why: 'switch_off' }
  if (!switchOn && params.connector !== 'xero') return { kind: 'refused', code: 'hand_post', reason: persistedSchemeUntreatableRefusal(persistedNumber) }

  const [order, refund] = await Promise.all([
    db.salesOrder.findUnique({
      where: { id: params.orderId },
      select: {
        currency: true, taxForeign: true, euVatRegime: true, euVatLineAccount: true, euVatRegimeStampedAt: true, euVatRegimeBasis: true, accountingInvoiceId: true,
        lines: { select: { id: true, sku: true, description: true, qty: true, unitPriceForeign: true, wclcFeeKind: true, productId: true, taxRateId: true, taxForeign: true, giftCard: true, taxRate: { select: { reportingCategory: true, schemePostingTaxType: true } } } },
      },
    }),
    db.salesOrderRefund.findUnique({
      where: { id: params.refundId },
      select: { creditNoteNumber: true, source: true, statedGrossForeign: true, eas182StatedTaxForeign: true, lines: { select: { id: true, salesOrderLineId: true, lineKind: true, postingTaxType: true, schemeTaxRateValue: true } } },
    }),
  ])
  if (!order || !refund) return { kind: 'refused', reason: 'the order or the refund could not be found to build its credit note' }
  const number = refund.creditNoteNumber ?? String(params.payload.creditNoteNumber ?? '(no number)')

  // THE STAMP, READ AND NEVER DECIDED AGAIN.
  if (order.euVatRegimeStampedAt === null) {
    // IMMUTABLE EVIDENCE FIRST. (a) a stamp: handled below. (b) no stamp, but IMS itself queued or posted an invoice for this order carrying the EU VAT treatment marker: a scheme order, whatever the rates map to now.
    if (await unstampedOrderIsScheme(db, params.orderId)) return { kind: 'refused', reason: noStampRefusal(number), code: 'hand_post' as const }
    // (c) no stamp and no invoice of IMS's: the invoice came from the storefront plugin before cut-over. ACCEPTED LIMIT: only the rates' CURRENT mapping can say whether it was a scheme sale, so removing a rate's scheme mapping while refunds of such pre-cut-over orders are still possible misclassifies them as ordinary. Do not remove scheme mappings from rates used on those orders.
    return persistedScheme ? { kind: 'refused', reason: persistedSchemeUntreatableRefusal(number), code: 'hand_post' as const } : { kind: 'skipped', why: 'not_scheme' }
  }
  if (order.euVatRegime === null) return persistedScheme ? { kind: 'refused', reason: persistedSchemeUntreatableRefusal(number), code: 'hand_post' } : { kind: 'skipped', why: 'not_scheme' }
  const regime = order.euVatRegime
  const vatAccount = (order.euVatLineAccount ?? '').trim()
  if (vatAccount === '') return { kind: 'refused', reason: `Credit note ${number}: the order's ${regime} stamp names no VAT account, so the VAT line cannot be posted. Nothing was queued.` }

  const payload = params.payload as { currency: string; lines: PayloadLine[]; lineAmountsIncludeTax?: boolean } & Record<string, unknown>
  const lines = payload.lines
  if (!Array.isArray(lines) || lines.length !== params.refundLineIds.length) return { kind: 'refused', reason: `Credit note ${number}: its lines and the refund's lines do not line up, so the EU VAT treatment cannot be applied. Nothing was queued.` }

  // ONE READ of the regime settings; the policy recorded is made from the very values read here.
  const mode = await readEuVatRegimeMode()
  if (mode === null) return { kind: 'refused', reason: `Credit note ${number}: the setting "eu_vat_regime_mode" holds a value that is neither adopt_plugin nor decide, so IMS cannot tell who decides the EU VAT regime. Nothing was queued.` }
  let cutIn: GiftCardCutIn
  try { cutIn = await readGiftCardFlagCutIn() } catch { cutIn = { state: 'invalid', raw: 'setting could not be read' } }
  let baseCurrency: string | null = null
  try { baseCurrency = await getBaseCurrencyCode() } catch { baseCurrency = null }
  const policy = regimePolicyOf({ mode, cutIn, ioss: params.accounts.ioss, ddp: params.accounts.ddp, fee: params.accounts.fee, rounding: params.accounts.rounding, baseCurrency })

  // A gift card is what the POSTED invoice says it is. No invoice IMS can read: no line is taken for one.
  const invoice = order.accountingInvoiceId ? (await readImportedInvoiceEvidence(db, params.orderId, order.accountingInvoiceId)).original : null

  const orderLineById = new Map(order.lines.map((line) => [line.id, line]))
  const refundLineById = new Map(refund.lines.map((line) => [line.id, line]))
  const lineKinds: CreditNoteLineKind[] = []
  const linePostingTypes: Array<string | null> = []
  // An amount with no order line is a gift card's where the payload marks it one, or where every line of the order is one.
  const everyLineIsGiftCard = order.lines.length > 0 && order.lines.every((line) => isStampedGiftCardLine(order.euVatRegimeBasis, line) || invoicedGiftCardVerdict(invoice, line) === 'gift-card')
  for (const [position, id] of params.refundLineIds.entries()) {
    const refundLine = refundLineById.get(id)
    if (!refundLine) return { kind: 'refused', reason: `Credit note ${number}: a refund line could not be found to read its posting type. Nothing was queued.` }
    const orderLine = refundLine.salesOrderLineId === null ? undefined : orderLineById.get(refundLine.salesOrderLineId)
    // A webshop order's gift card is known from its own stamp, whatever rate its line names; any other order's from the invoice it posted.
    const giftCard = orderLine === undefined ? 'other' : isStampedGiftCardLine(order.euVatRegimeBasis, orderLine) ? 'gift-card' : invoicedGiftCardVerdict(invoice, orderLine)
    if (giftCard === 'uncertain') return { kind: 'refused', reason: unmatchedGiftCardRefusal(number), code: 'hand_post' }
    const unlinkedCard = lines[position]!.noTaxKind === 'gift-card-no-tax' || ((refundLine.lineKind ?? 'sale') === 'sale' && everyLineIsGiftCard)
    lineKinds.push(orderLine === undefined ? (unlinkedCard ? 'gift-card' : 'goods') : giftCard === 'gift-card' ? 'gift-card' : storedLineKindOf(orderLine))
    linePostingTypes.push(refundLine.postingTaxType)
  }

  // The invoice's posting type was not recorded on a refund line (its stamp predates the type being kept): a person posts it, on a refused row.
  // A gift card is not on the scheme type and an untaxed fee is not either (see applyEuVatCreditNoteTreatment): the one's snapshot is never judged, the other's only when nothing else is there.
  const judged = creditNoteTypedPositions(lineKinds)
  if (judged.some((index) => (linePostingTypes[index] ?? '').trim() === '')) return { kind: 'refused', reason: noInvoicedTypeRefusal(number), code: 'hand_post' }

  // THE FROZEN BASIS. Every figure below comes from the refund itself, snapshotted when it was created (each line's VAT rate and the refund's gross): never from a TaxRate or a setting read now, so a retry after a rate changed posts what the refund was. A refund with no frozen basis
  // (created before it was kept, or a line whose rate could not be priced then) is posted by hand.
  const frozenRates = params.refundLineIds.map((id) => refundLineById.get(id)?.schemeTaxRateValue ?? null)
  const wholeOrderReversal = refund.source === 'CHARGEBACK_POLLER'
  // A rate-182 refund (the EAS plugin books its own tax rate) is priced from the refund's own stated figures, so its lines' frozen rates are not needed.
  const rate182 = refund.eas182StatedTaxForeign !== null
  if (!wholeOrderReversal && (refund.statedGrossForeign === null || (!rate182 && judged.some((index) => frozenRates[index] === null)))) return { kind: 'refused', reason: noFrozenBasisRefusal(number), code: 'hand_post' }
  let net = toDecimal(0)
  let pricedTax = toDecimal(0)
  for (const [index, line] of lines.entries()) {
    const lineNet = predictedUntaxedTotal({ currency: payload.currency, lines: [{ quantity: line.quantity, unitAmount: line.unitAmount, accountCode: line.accountCode }] })
    if (lineNet === null) return { kind: 'refused', reason: `Credit note ${number}: an amount on line ${index + 1} cannot be read. Nothing was queued.` }
    net = net.plus(lineNet)
    const rate = frozenRates[index]
    if (rate !== null && rate !== undefined && lineKinds[index] !== 'gift-card') pricedTax = pricedTax.plus(toDecimal(line.quantity).times(toDecimal(line.unitAmount)).times(toDecimal(rate)))
  }

  // The refund's own tax total, and the amount the document must total. A whole-order reversal (the payment poller's chargeback) reverses the order's whole collected VAT.
  let figures: ReturnType<typeof refundTaxAndTotal>
  let reversalRounding: { amount: string; accountCode: string } | null = null
  let reversedInvoice: Record<string, unknown> | null = null
  if (refund.source === 'CHARGEBACK_POLLER') {
    // The target, the VAT and any rounding reversal come from the invoice payload of the version CONFIRMED in Xero (`invoiceToReverse`: a newer row that is queued, failed or of unknown outcome refuses), and the reversal must equal it.
    const invoiceRows = await db.accountingSyncLog.findMany({
      where: { type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] }, referenceType: 'SalesOrder', referenceId: params.orderId },
      select: { ...LEDGER_STANDING_SELECT, createdAt: true, payload: true },
    })
    const picked = invoiceToReverse(invoiceRows)
    if (!picked.ok) return { kind: 'refused', reason: reversalNotProvenRefusal(number, picked.reason), code: 'hand_post' }
    const proven = wholeOrderReversalFigures({ invoice: picked.payload, currency: payload.currency, net })
    if (!proven.ok) return { kind: 'refused', reason: reversalNotProvenRefusal(number, proven.reason), code: 'hand_post' }
    reversalRounding = proven.rounding
    reversedInvoice = picked.payload
    figures = { ok: true, vatAmount: proven.vatAmount, refundTotal: proven.refundTotal }
  } else if (rate182) {
    // RATE 182: the tax the refund states across ALL its rate ids, confirmed against its own gross and held to the order's VAT not already refunded.
    const priorTax = await priorRefundedTax(db, params.orderId, params.refundId, toDecimal(order.taxForeign))
    figures = eas182RefundFigures({ net, statedGross: toDecimal(refund.statedGrossForeign!), statedTax: toDecimal(refund.eas182StatedTaxForeign!), orderTax: toDecimal(order.taxForeign), priorRefundedTax: priorTax, currency: payload.currency, toleranceMinorUnits: lines.length + 1, orderAllowanceMinorUnits: order.lines.length + 1 })
  } else {
    figures = refundTaxAndTotal({ net, pricedTax, rawGross: net.plus(pricedTax), statedGross: refund.statedGrossForeign === null ? null : toDecimal(refund.statedGrossForeign), currency: payload.currency, toleranceMinorUnits: lines.length + 1 })
  }
  if (!figures.ok) return { kind: 'refused', reason: `Credit note ${number}: ${figures.reason}. Nothing was queued.` }

  const types = new Set(judged.map((index) => (linePostingTypes[index] ?? '').trim()))
  const onlyType = types.size === 1 && !types.has('') ? [...types][0]! : null
  const plan: EuVatCreditNotePlan = {
    regime,
    vatAccount,
    lineKinds,
    linePostingTypes,
    feeAccount: params.accounts.fee,
    vatAmount: figures.vatAmount,
    refundTotal: figures.refundTotal,
    vatDescription: `${DESTINATION_LABEL[regime]}`,
    roundingReversal: reversalRounding,
    // Asked only when there is one type to ask about; the pure treatment refuses a blank or mixed set by itself.
    schemePostingTypeProblem: onlyType === null ? null : await storedSchemePostingTypeProblem(onlyType, params.now),
  }
  const treated = applyEuVatCreditNoteTreatment(payload, plan)
  if (!treated.ok) return { kind: 'refused', reason: `Credit note ${number}: ${treated.reason}. Nothing was queued.` }
  // A whole-order reversal must book through the SAME accounts and tax types as the invoice it cancels, not the settings in force now.
  if (reversedInvoice !== null) {
    const accountsDiffer = reversalAccountsDifference(reversedInvoice, treated.payload.lines as never, payload.currency)
    if (accountsDiffer !== null) return { kind: 'refused', reason: reversalNotProvenRefusal(number, accountsDiffer), code: 'hand_post' }
  }
  // THE HOLD, decided last: only a credit note that would otherwise post is counted. The first N rate-182 credit notes are a refused, settle-by-hand row (never sent); after that they post.
  if (rate182) {
    const hold = await decideRefund182Hold(params.refundId, async (place) => params.enqueueHeldRow(refund182HeldRefusal({ creditNoteNumber: number, heldNumber: place.heldNumber, threshold: place.threshold ?? place.heldNumber, vatAccount, vatAmount: figures.vatAmount, refundTotal: figures.refundTotal, currency: payload.currency })))
    if ('handledByHand' in hold) return { kind: 'hold_handled', outcome: hold.outcome }
    if ('conflict' in hold) { await recordHoldConflict(params.orderId, params.refundId, number); return { kind: 'hold_conflict', outcome: hold.outcome } }
    if (hold.held) {
      if (hold.queued && hold.reconciled) {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: params.orderId, action: 'refund_182_hold_reconciled', tag: 'accounting', level: 'WARNING',
          description: `Credit note ${number} (a refund whose VAT is on WooCommerce rate 182) already had its held row queued by an earlier attempt that was never counted; it is counted now as number ${hold.heldNumber}${hold.threshold === null ? '' : ` (the first ${hold.threshold} are held)`}, even if that takes the count past the threshold, because the hold is real. It is on the sync exceptions page and is never sent.`,
          metadata: { refundId: params.refundId },
        }).catch(() => { /* the refused row is what holds it; logging must not throw */ })
      }
      if (hold.queued && hold.newlyHeld && !hold.reconciled) {
        await logActivity({
          entityType: 'SALES_ORDER', entityId: params.orderId, action: 'refund_182_credit_note_held', tag: 'accounting', level: 'WARNING',
          description: `Credit note ${number} (a refund whose VAT is on WooCommerce rate 182) was held for review: number ${hold.heldNumber}${hold.threshold === null ? ', counted against a threshold that is not a whole number' : ` of the first ${hold.threshold}`}. It is on the sync exceptions page and is never sent.`,
          metadata: { refundId: params.refundId },
        }).catch(() => { /* the refused row is what holds it; logging must not throw */ })
      }
      return { kind: 'held', outcome: hold.queued || !hold.rowMissing ? hold.outcome : unmetOutcome(hold.outcome) }
    }
  }
  return {
    kind: 'treated',
    payload: {
      ...treated.payload,
      [EU_VAT_TREATMENT_PAYLOAD_KEY]: {
        applied: true,
        document: 'credit-note',
        route: 'scheme',
        regime: treated.applied.regime,
        schemePostingTaxType: treated.applied.schemePostingTaxType,
        vatAccount,
        vatAmount: figures.vatAmount,
        refundTotal: figures.refundTotal,
        feesRecoded: treated.applied.feesRecoded,
        regimePolicy: policy,
      },
    },
    regimePolicy: policy,
  }
}

/** The operator-visible record of a refused credit note (the obligation stays unmet, so the refund stays marked for retry). */
export async function recordCreditNoteTreatmentRefusal(input: { orderId: string; refundId: string; reason: string }): Promise<void> {
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: input.orderId,
    action: 'refund_credit_note_eu_vat_refused',
    tag: 'accounting',
    level: 'WARNING',
    description: input.reason,
    metadata: { refundId: input.refundId },
  }).catch(() => { /* the unmet obligation is what the ledger acts on; logging must not throw */ })
}


/** The operator notice for a hold that could not be applied because a sendable (or posted) credit note already exists for the refund. */
async function recordHoldConflict(orderId: string, refundId: string, number: string): Promise<void> {
  await logActivity({
    entityType: 'SALES_ORDER', entityId: orderId, action: 'refund_182_hold_conflict', tag: 'accounting', level: 'WARNING',
    description: `Credit note ${number} (a refund whose VAT is on WooCommerce rate 182) could NOT be held for review: a credit note for this refund was already queued to be sent, or already posted, before the hold applied. Nothing was held or counted and that credit note was left as it is. Check Xero for credit note ${number} and review it there.`,
    metadata: { refundId },
  }).catch(() => { /* the untouched row stands; logging must not throw */ })
}

/** The held row's enqueue said queued but wrote no refused row: the obligation is unmet (a retry holds it again), whatever the enqueue said. */
function unmetOutcome(outcome: AccountingEnqueueOutcome): AccountingEnqueueOutcome {
  return { queued: false, reason: 'refused', connector: outcome.connector ?? null }
}
