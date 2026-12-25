/**
 * THE EU IOSS / VOEC / DDP TREATMENT OF AN IMPORTED WOOCOMMERCE SALES INVOICE: the part that touches the database and the order.
 *
 * `treatImportedSalesInvoice` is called by the importer after it has built the invoice payload and BEFORE the payload is queued or parked for a missing invoice number. It
 *   1. checks the Sales Invoices switch: while that is off (or the accounting connector is not Xero, or the order carries store credit, whose invoice is refused whole) it returns `skipped` and
 *      touches NOTHING: no fact is read, no stamp is written, the payload is not copied;
 *   2. gathers the facts (eu-vat-facts.ts) and decides and stamps the order's regime ONCE, in an order-locked transaction (`stampEuVatRegime`); a REFUSE stamps nothing and comes back `refused`;
 *   3. builds the plan (route, line kinds, fee/rounding accounts, order total) and hands the payload to the pure `applyEuVatTreatment`.
 * A stamped order is never re-derived: the regime and VAT account come from the stamp, and only the figures (VAT amount, zero-rated type) are read from the order again; an order whose stamp and facts now
 * contradict each other refuses.
 *
 * DRAFT VERSUS LIVE IS NOT DECIDED HERE. The status Xero receives comes from the per-type posting mode (`xero_sync_sales_invoice`: draft sends DRAFT, submitted AUTHORISED), which the queue stamps on the
 * row; nothing in this module reads or sets it.
 *
 * Scope: invoices IMS builds from a WooCommerce order. A manual (native) sales order has none of these facts and is not treated.
 */
import { db } from '@/lib/db'
import { UNRECONCILED_TAX_PAYLOAD_KEY as EU_UNRECONCILED_KEY } from '@/lib/domain/accounting/document-tax-reconciliation'
import { logActivity } from '@/lib/activity-log'
import { resolveEuVatRegime, type RegimeWarning } from '@/lib/domain/accounting/eu-vat-regime'
import { readEuVatRegimeStamp, stampEuVatRegime } from '@/lib/domain/accounting/eu-vat-regime-stamp'
import type { Prisma } from '@/app/generated/prisma/client'
import {
  applyEuVatTreatment, EU_VAT_TREATMENT_PAYLOAD_KEY, lineKindsOf, provisionalStampFromDecision, routeFor, type EuVatTreatmentPlan, type TreatablePayload,
} from '@/lib/domain/accounting/eu-vat-treatment'
import { storedSchemePostingTypeProblem } from '@/lib/connectors/xero/scheme-posting-check'
import { currentWcTaxBinding, recordWcTaxBinding, type InvoiceTaxTypesInput, type WcTaxBinding } from './wc-tax-binding'
import { GiftCardAnswersChangedError, giftCardAnswersChanged, type GiftCardAnswersUsed } from './gift-card-line-resolution'
import { buildEuVatRegimeInputFromSettings, readEuVatRegimeMode, readGiftCardFlagCutIn } from './eu-vat-facts'
import type { GiftCardCutIn } from '@/lib/domain/accounting/eu-vat-settings'
import { regimePolicyOf, type RegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import type { MappedLine } from './field-mapping'
import type { WcFullOrder } from './types'

export { regimePolicyOf, type RegimePolicy }

/**
 * THE REGIME SETTINGS ARE READ ONCE: the mode and the gift-card cut-in are read here, the SAME values build the regime input the decision is made on, and the policy record is made from those same values. Nothing that records the policy reads a setting again, so a setting changed
 * while a treatment runs can never be recorded as the policy of a decision made under the old value.
 */
async function readRegimeInputOnce(
  client: Parameters<typeof buildEuVatRegimeInputFromSettings>[0], order: WcFullOrder, accounts: { ioss: string | null; ddp: string | null; fee: string | null; rounding: string | null },
): Promise<{ ok: true; input: Awaited<ReturnType<typeof buildEuVatRegimeInputFromSettings>>; policy: RegimePolicy; answersUsed: GiftCardAnswersUsed | undefined } | { ok: false; reason: string }> {
  const mode = await readEuVatRegimeMode()
  if (mode === null) return { ok: false, reason: 'the setting "eu_vat_regime_mode" holds a value that is neither adopt_plugin nor decide, so IMS cannot tell who decides the EU VAT regime' }
  let cutIn: GiftCardCutIn
  try { cutIn = await readGiftCardFlagCutIn() } catch { cutIn = { state: 'invalid', raw: 'setting could not be read' } }
  let baseCurrency: string | null = null
  try { baseCurrency = await getBaseCurrencyCode() } catch { baseCurrency = null }
  const answers: { value?: GiftCardAnswersUsed } = {}
  const input = await buildEuVatRegimeInputFromSettings(client, order, accounts, { mode, answersUsed: answers, ...(baseCurrency === null ? {} : { baseCurrency }) }, async () => cutIn)
  return { ok: true, input, answersUsed: answers.value, policy: regimePolicyOf({ mode, cutIn, ioss: accounts.ioss, ddp: accounts.ddp, fee: accounts.fee, rounding: accounts.rounding, baseCurrency }) }
}

export type EuVatTreatmentAccounts = { ioss: string | null; ddp: string | null; fee: string | null; rounding: string | null }

export type TreatedInvoiceOutcome =
  /** Nothing was read or written: the switch is off, the connector is not Xero, or the order carries store credit. */
  | { kind: 'skipped'; why: 'switch_off' | 'store_credit' | 'unreconciled' }
  /** The payload with the treatment applied, and what it did. */
  | { kind: 'treated'; payload: Record<string, unknown>; warnings: RegimeWarning[]; /** Preview only: whether the stamp used was the order's own or an in-memory decision. Absent for the importer. */ stampSource?: 'stored' | 'provisional'; /** The order's tax binding as it was when the treatment ran (recorded in the marker). */ taxBinding: WcTaxBinding; /** The regime settings the decision was made under, from the one read (recorded on the hold). */ regimePolicy: RegimePolicy }
  /** The order cannot be invoiced as it is: the reason is the operator-facing sentence the document is stamped with. */
  | { kind: 'refused'; reason: string; /** The store ids of the lines whose gift-card flag is unsettled, when that is why (an operator can answer for them). */ giftCardLineIds?: number[] }

export async function treatImportedSalesInvoice(params: {
  orderId: string
  wcOrder: WcFullOrder
  payload: Record<string, unknown>
  mappedLines: ReadonlyArray<Pick<MappedLine, 'isFeeLine' | 'wclcFeeKind' | 'forceNoTax' | 'taxForeign'> & { externalTaxRateId?: number | null; externalLineItemId?: number | null }>
  /** The accounting connector whose chart the payload's account codes came from. */
  connector: string | null
  /** What the tax binding needs from the importer: the reverse-charge sales setting and the output of the builder's own function (`resolveWcInvoiceTaxTypes`). */
  taxBindingDeps: { reverseChargeSalesTaxType: string | null | undefined; invoiceTypes: InvoiceTaxTypesInput }
  accounts: EuVatTreatmentAccounts
  storeCreditForeign: { gt(value: number): boolean }
  /**
   * Store-credit settlement ON (lib/domain/accounting/store-credit-settlement.ts): the order's store credit, GROSS. The treatment then applies to a credit order too, and the invoice is
   * checked against the order total PLUS that credit (the document states the full goods value; the credit is settled against it, not taken off it). Absent = a credit order is skipped, as ever.
   */
  settledCreditForeign?: Decimal
  now: Date
}): Promise<TreatedInvoiceOutcome> {
  // THE SWITCH, ASKED FIRST AND ASKED OF THE CHART'S CONNECTOR (the same verdict the enqueue gives): off means nothing here runs.
  const { isAccountingSyncTypeEnabledFor } = await import('@/lib/accounting')
  if (params.connector !== 'xero' || !(await isAccountingSyncTypeEnabledFor(params.connector, 'SALES_INVOICE'))) return { kind: 'skipped', why: 'switch_off' }
  // A store-credit invoice is refused whole by its own fence until the store-credit lines exist; it is neither stamped nor re-typed here. (With settlement on it is treated like any other.)
  if (params.storeCreditForeign.gt(0) && params.settledCreditForeign === undefined) return { kind: 'skipped', why: 'store_credit' }
  // A document the importer already stamped as not totalling the order (`_taxUnreconciled`) is neither stamped nor treated: the poster refuses it whatever the treatment does, and a treated copy could not be un-treated when the cause is fixed. A held one is re-evaluated by the re-import, which treats it once it totals the order.
  if (EU_UNRECONCILED_KEY in params.payload) return { kind: 'skipped', why: 'unreconciled' }

  // Every input that decides a line's and the shipping's posted tax type, as the order resolves them now: recorded in the marker, so a held invoice can be compared with the order before it is released.
  const taxBinding = await currentWcTaxBinding(params.wcOrder, params.mappedLines, params.taxBindingDeps)
  const read = await readRegimeInputOnce(db, params.wcOrder, params.accounts)
  if (!read.ok) return { kind: 'refused', reason: read.reason }
  const { input, policy, answersUsed } = read
  const decision = resolveEuVatRegime(input)
  // The input above read the operator's gift-card answers BEFORE the order lock. Inside the stamp transaction (which holds the order's row lock, the same lock the answer action takes) they are read again, and if they differ the
  // transaction rolls back with nothing stamped: the stamp is write-once, so it must never record a decision made on an answer that has since changed. The next import reads the current answer.
  let outcome: Awaited<ReturnType<typeof stampEuVatRegime>>
  try {
    outcome = await db.$transaction((tx) => stampEuVatRegime(tx, params.orderId, async () => {
      if (answersUsed !== undefined && await giftCardAnswersChanged(tx, String(params.wcOrder.id), answersUsed)) throw new GiftCardAnswersChangedError()
      return input
    }, params.now), { maxWait: 5_000, timeout: 20_000 })
  } catch (error) {
    if (error instanceof GiftCardAnswersChangedError) return { kind: 'refused', reason: 'a gift-card answer for this order changed while its EU VAT regime was being decided, so nothing was recorded. Re-import the order from WooCommerce to decide it with the current answer' }
    throw error
  }
  if (outcome.kind === 'refused') return { kind: 'refused', reason: `the order's EU VAT regime cannot be established (${outcome.code}): ${outcome.reason}`, ...(outcome.giftCardLineIds ? { giftCardLineIds: outcome.giftCardLineIds } : {}) }
  if (outcome.kind === 'order_not_found') return { kind: 'refused', reason: 'the sales order could not be found to record its EU VAT regime' }

  if (outcome.kind === 'stamped' && outcome.warnings.length > 0) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: params.orderId,
      action: 'eu_vat_regime_warning',
      tag: 'accounting',
      level: 'WARNING',
      description: `EU VAT regime decided for WooCommerce order ${String(params.wcOrder.number)}, with warnings: ${outcome.warnings.map((w) => w.message).join(' | ')}`,
      metadata: { connector: 'woocommerce', externalOrderId: String(params.wcOrder.id), warnings: outcome.warnings.map((w) => w.code) },
    })
  }

  const stamp = outcome.stamp
  return completeTreatment(params, stamp, decision, input, outcome.kind === 'stamped' ? outcome.warnings : [], taxBinding, policy)
}

/** What the treated invoice must total: the order total, plus the store credit that is settled against the invoice (it states the full goods value). The order total alone when there is no settled credit. */
export function documentTotalOf(params: { wcOrder: WcFullOrder; settledCreditForeign?: Decimal }): string {
  const total = String(params.wcOrder.total ?? '')
  if (params.settledCreditForeign === undefined) return total
  try {
    return toDecimal(total).plus(params.settledCreditForeign).toString()
  } catch {
    return total
  }
}

/**
 * THE LINES SETTLED AS GIFT CARDS FROM THE REGIME INPUT (the plugin's `_o3d_is_voucher` flag, or the operator's answer on the resolution screen, which `buildEuVatRegimeInputFromSettings` has already applied to `goodsLines`),
 * under the same conditions the importer marks a plugin-flagged voucher (`giftCardNoTax`): a goods line with no WooCommerce tax rate id and no tax. Aligned with the payload lines. The pure treatment leaves these on No VAT.
 */
export function operatorGiftCardLinesOf(
  mappedLines: ReadonlyArray<{ isFeeLine?: boolean; taxForeign: number; externalTaxRateId?: number | null; externalLineItemId?: number | null }>,
  goodsLines: ReadonlyArray<{ lineId?: number; voucherStrict?: 'yes' | 'no' | 'unknown' }>,
): boolean[] {
  const settledYes = new Set(goodsLines.flatMap((line) => (line.lineId !== undefined && line.voucherStrict === 'yes' ? [line.lineId] : [])))
  return mappedLines.map((line) => line.isFeeLine !== true && typeof line.externalLineItemId === 'number' && settledYes.has(line.externalLineItemId)
    && !(typeof line.externalTaxRateId === 'number' && line.externalTaxRateId > 0) && Number(line.taxForeign) <= 0.000001)
}

/** The route, the plan and the pure treatment, from a stamp already in hand: shared by the import (which stamps) and the held-invoice preview (which only reads the stamp). */
async function completeTreatment(params: Parameters<typeof treatImportedSalesInvoice>[0], stamp: Parameters<typeof routeFor>[0], decision: Parameters<typeof routeFor>[1], input: Parameters<typeof routeFor>[2], warnings: RegimeWarning[], taxBinding: WcTaxBinding, policy: RegimePolicy, stampSource?: 'stored' | 'provisional'): Promise<TreatedInvoiceOutcome> {
  const routed = routeFor(stamp, decision, input)
  if (!routed.ok) return { kind: 'refused', reason: routed.reason }

  const plan: EuVatTreatmentPlan = {
    route: routed.route,
    lineKinds: lineKindsOf(params.mappedLines),
    feeAccount: params.accounts.fee,
    roundingAccount: params.accounts.rounding,
    orderTotal: documentTotalOf(params),
    lineTax: params.mappedLines.map((line) => String(line.taxForeign)),
    // Asked only for a scheme order: the stored Xero list must show the zero-rated posting type to be known, ACTIVE and exactly 0%.
    operatorGiftCardLines: operatorGiftCardLinesOf(params.mappedLines, input.goodsLines),
    schemePostingTypeProblem: routed.route.kind === 'scheme' ? await storedSchemePostingTypeProblem(routed.route.schemePostingTaxType, params.now) : null,
  }
  const treated = applyEuVatTreatment(params.payload as TreatablePayload, plan)
  if (!treated.ok) return { kind: 'refused', reason: treated.reason }
  // An order the treatment left exactly as it was (no scheme, no B2B, no fee) keeps its payload byte for byte.
  if (treated.applied.route === 'none' && treated.applied.feesRecoded === 0) return { kind: 'treated', payload: params.payload, warnings, taxBinding, regimePolicy: policy, ...(stampSource ? { stampSource } : {}) }
  return {
    kind: 'treated',
    payload: {
      ...treated.payload,
      [EU_VAT_TREATMENT_PAYLOAD_KEY]: {
        applied: true,
        route: treated.applied.route,
        regime: treated.applied.regime,
        orderTotal: documentTotalOf(params),
        // The tax rates the lines and shipping carried BEFORE the treatment re-typed them (and what each resolves to): a held invoice is compared with the order's binding before release.
        taxBinding: recordWcTaxBinding(taxBinding),
        schemePostingTaxType: routed.route.kind === 'scheme' ? routed.route.schemePostingTaxType : null,
        vatAccount: routed.route.kind === 'scheme' ? routed.route.vatAccount : null,
        feesRecoded: treated.applied.feesRecoded,
        roundingAdjustment: treated.applied.roundingAdjustment,
        regimePolicy: policy,
      },
    },
    warnings,
    taxBinding,
    regimePolicy: policy,
    ...(stampSource ? { stampSource } : {}),
  }
}

/**
 * THE TREATMENT AS IT WOULD BE APPLIED NOW, WRITING NOTHING: the same mode, regime input, route and pure treatment as `treatImportedSalesInvoice`, but the order's EXISTING stamp is read (through `client`) instead of written, and is used only if it still agrees
 * with the fresh decision (`routeFor` refuses otherwise). A held invoice is compared with this before it is released.
 */
export async function previewTreatedSalesInvoice(
  client: Prisma.TransactionClient,
  params: Parameters<typeof treatImportedSalesInvoice>[0],
  /**
   * SHADOW ONLY (the EU VAT shadow report). `assumeSwitchOn` skips the Sales Invoices switch for this call, in memory: the setting is not read and not changed. `provisionalStamp` decides an UNSTAMPED order's regime in memory from the fresh decision
   * (`provisionalStampFromDecision`) and never writes it; an order that has a stamp is still built through its own stamp. Both default off, so the held-invoice check is unchanged.
   */
  options?: { assumeSwitchOn?: boolean; provisionalStamp?: boolean },
): Promise<TreatedInvoiceOutcome> {
  if (options?.assumeSwitchOn !== true) {
    const { isAccountingSyncTypeEnabledFor } = await import('@/lib/accounting')
    if (params.connector !== 'xero' || !(await isAccountingSyncTypeEnabledFor(params.connector, 'SALES_INVOICE'))) return { kind: 'skipped', why: 'switch_off' }
  } else if (params.connector !== 'xero') return { kind: 'skipped', why: 'switch_off' }
  if (params.storeCreditForeign.gt(0)) return { kind: 'skipped', why: 'store_credit' }
  if (EU_UNRECONCILED_KEY in params.payload) return { kind: 'skipped', why: 'unreconciled' }
  const taxBinding = await currentWcTaxBinding(params.wcOrder, params.mappedLines, params.taxBindingDeps)
  const read = await readRegimeInputOnce(client, params.wcOrder, params.accounts)
  if (!read.ok) return { kind: 'refused', reason: read.reason }
  const { input, policy } = read
  const decision = resolveEuVatRegime(input)
  const stored = await readEuVatRegimeStamp(client, params.orderId)
  if (stored === null) {
    if (options?.provisionalStamp !== true) return { kind: 'refused', reason: 'the order carries no EU VAT regime stamp' }
    const provisional = provisionalStampFromDecision(decision, params.now)
    if (provisional === null) return { kind: 'refused', reason: decision.kind === 'REFUSE' ? `the order's EU VAT regime cannot be established (${decision.code}): ${decision.reason}` : 'the order carries no EU VAT regime stamp' }
    return completeTreatment(params, provisional, decision, input, decision.kind === 'REFUSE' ? [] : decision.warnings, taxBinding, policy, 'provisional')
  }
  return completeTreatment(params, stored, decision, input, options?.provisionalStamp === true && decision.kind !== 'REFUSE' ? decision.warnings : [], taxBinding, policy, options?.provisionalStamp === true ? 'stored' : undefined)
}

/**
 * WHETHER THE EU TREATMENT WOULD POST THE GOODS LINES ON ITS OWN ZERO-RATED TYPE (a scheme or B2B zero-rate route), WRITING NOTHING. The reverse-charge swap setting changes nothing about such an order, so the importer asks this
 * before it decides whether an empty swap withholds a credit order's settlement. The order's own stamp is used when it has one, else the decision made in memory (never stored). Anything that cannot be decided answers false (the order is then
 * treated as one the swap matters to, the cautious side: it is withheld, never posted on a taxable code).
 */
export async function euTreatmentRetypesGoodsLines(
  client: Prisma.TransactionClient,
  params: { orderId: string; wcOrder: WcFullOrder; connector: string | null; accounts: EuVatTreatmentAccounts; now: Date },
): Promise<boolean> {
  if (params.connector !== 'xero') return false
  try {
    const read = await readRegimeInputOnce(client, params.wcOrder, params.accounts)
    if (!read.ok) return false
    const decision = resolveEuVatRegime(read.input)
    const stored = await readEuVatRegimeStamp(client, params.orderId)
    const stamp = stored ?? provisionalStampFromDecision(decision, params.now)
    if (stamp === null) return false
    const routed = routeFor(stamp, decision, read.input)
    return routed.ok && (routed.route.kind === 'scheme' || routed.route.kind === 'b2b_zero_rate')
  } catch {
    return false
  }
}
