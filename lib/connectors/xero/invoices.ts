/**
 * Push sales invoices (ACCREC) to Xero.
 */

import { GIFT_CARD_SOLD_ACCOUNT_SETTING } from '@/lib/domain/accounting/gift-card-sold-account'
import { xeroPost } from './api'
import { assertXeroLineQuantitiesKept, planXeroRoundingLine, xeroUnitDpFields, type XeroRoundingPlanInput, type XeroTaxRateOf, type XeroTotalLine } from './write-path'
import { resolveUnitDpRoundingAccount } from './unit-dp-rounding'
import { loadStoredXeroRateOf } from './tax-rate-lookup'
import { couponTotalsMismatch } from './coupon-totals-check'
import { XeroCouponDiscountShapeError, isXeroCouponDiscountShapeError, lineTakesDiscountShape, planCouponDiscountLines } from './coupon-discount-lines'
import { findOrCreateContact } from './contacts'
import { findOrCreateItem } from './items'
import { xeroDocumentRevisionAt } from './document-revision'
import { foreignCurrencyRateProblem, isXeroForeignCurrencyRateError, xeroCurrencyRateOrRefuse } from './fx'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import {
  withAccountingEgressAuthorization,
  type AccountingEgressRequest,
} from '@/lib/connectors/accounting-egress-authorization'
import { connectorEmitsDiscount, discountPartsOf, connectorEmitsShipping, salesDocumentTaxTypeRefusal } from '@/lib/domain/accounting/sales-document-tax-types'
import type { InvoiceData, InvoiceLine } from '../types'

/**
 * A PRECONDITION THAT MUST STILL HOLD WHEN THE REQUEST ACTUALLY LEAVES (o3d-k26m.5 r5, moved r6).
 *
 * `pushSalesInvoice` does not post first. It PREPARES — `findOrCreateContact` is a Xero round trip
 * and `findOrCreateItem` is another one per distinct item code, each through the same rate-limited
 * client whose in-request budget is six minutes PER CALL — so anything the caller checked before
 * calling this function may have been true minutes ago and false now. For the invoice-number
 * ownership fence that gap is the whole hazard: the create is update-or-create on the number, and an
 * exclusion that lapsed during preparation is an exclusion that is not there when the write happens.
 *
 * ROUND 5 RAN THIS HERE, as the last statement before `xeroPost`. ROUND 6 STOPPED RUNNING IT HERE,
 * because `xeroPost` is not the write: it resolves auth (which can refresh a token over the network),
 * then waits for rate-limit budget, then retries a 429 with sleeps of up to 90 seconds. "Immediately
 * before `xeroPost`" was still minutes before the socket, and the gap round 5 meant to close was
 * simply moved one layer down.
 *
 * So this module no longer EVALUATES the precondition. It SCOPES it — see
 * accounting-egress-authorization.ts — around the one call whose write it authorises, and the
 * evaluation happens inside `performRequest`, on every attempt, as the last statement before the
 * bytes move. A refusal comes back as an ordinary failure with `status: 0`, and NOTHING IS SENT.
 *
 * The scope is around the write ALONE, never around the preparation calls above it: this precondition
 * takes an exclusive slot, and taking it before the contact and item lookups is round 4's placement
 * arriving from the other direction.
 *
 * Deliberately generic and deliberately narrow: this module knows only that some callers have a
 * precondition that must hold at the instant of the write, not what it is. The sibling branch
 * o3d-batch-small2 named this exact seam as the residual its per-mutation claim fence could not
 * reach ("closing that needs a hook threaded through the connector modules"); when the two land
 * together its claim re-take belongs in the same authorisation rather than at the call site.
 *
 * IT IS ASKED ABOUT A REQUEST, NOT IN THE ABSTRACT (r7). The check receives the outgoing request as
 * the seam describes it — chiefly the organisation it is addressed to, taken from the very `auth` the
 * request was built from. A precondition established from an earlier call (the invoice-number fence's
 * ledger answer is one) is only about the organisation that produced it, so without this the check
 * could confirm a number was free in one Xero organisation while the create landed in another.
 */
export type BeforeRemoteWrite = (
  request: AccountingEgressRequest,
) => Promise<{ ok: true } | { ok: false; error: string }>

/**
 * Run `send` with `check` — if there is one — applying at the instant its request reaches the wire.
 *
 * The adaptation is one line and it is the whole point of having it here rather than at the caller:
 * `BeforeRemoteWrite` speaks in results (`{ ok }`) because that is what reads well at the fence, and
 * the egress seam speaks in refusals (a reason, or `null`) because a refusal that cannot name itself
 * is not usable in an error message. Neither is converted anywhere else.
 *
 * A refusal is not thrown. It comes back as the `xeroPost` result with `status: 0` and the reason in
 * `error`, which is the same shape a never-connected call already produces — so the caller's existing
 * `res.error ?? 'Failed to create invoice'` reports the fence's own words, unprefixed by an HTTP
 * status Xero never issued.
 */
export function withSalesInvoiceAuthorization<T>(check: BeforeRemoteWrite | undefined, send: () => Promise<T>): Promise<T> {
  if (!check) return send()
  return withAccountingEgressAuthorization(
    {
      connector: 'xero',
      name: 'sales-invoice-precondition',
      // The request is passed STRAIGHT THROUGH. What the seam knows about the outgoing call — which
      // organisation it is addressed to, taken from the auth it was built from — is exactly what a
      // precondition holding an answer from an earlier call needs in order to bind that answer to
      // this write. Narrowing or re-deriving it here would put a second reading between the two.
      authorize: async (request) => {
        const cleared = await check(request)
        return cleared.ok ? null : cleared.error
      },
    },
    send,
  )
}

/** Told, after a coupon-discount-shaped document posted, when Xero's returned totals differ from the model's prediction (see coupon-totals-check.ts). Never changes the result. */
export type CouponTotalsMismatchHook = (detail: string) => Promise<void>

async function reportCouponTotals(data: InvoiceData, sent: Record<string, unknown>, inv: { Total?: number; TotalTax?: number }, hook: CouponTotalsMismatchHook | undefined): Promise<void> {
  if (!hook || data.couponDiscountToAccount !== true || !data.lines.some(lineTakesDiscountShape)) return
  try {
    const detail = await couponTotalsMismatch(`Sales invoice ${data.invoiceNumber ?? '(no number)'}`, sent, inv)
    if (detail) await hook(detail)
  } catch { /* a visibility check must never fail a posted document */ }
}

type XeroInvoiceResponse = {
  Invoices: Array<{
    InvoiceID: string
    InvoiceNumber: string
    Status: string
    Total?: number
    TotalTax?: number
    AmountDue?: number
    // o3d-cvj9 r3: Xero's own revision stamp for the document, applied by THIS write. It is what
    // orders two competing revisions of one invoice — see xeroDocumentRevisionAt.
    UpdatedDateUTC?: string
  }>
}

/** A sales invoice that would have posted a line with no decided tax type. Thrown by the builder; `prepareSalesInvoicePayload` turns it into a refusal. */
export class XeroSalesDocumentTaxTypeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XeroSalesDocumentTaxTypeError'
  }
}

export function isXeroSalesDocumentTaxTypeError(error: unknown): error is XeroSalesDocumentTaxTypeError {
  return error instanceof XeroSalesDocumentTaxTypeError
}

// Exported for unit tests: the payload shape is where coupon/discount arithmetic actually resolves, and it
// is far cheaper to pin here than through a full-chain order (o3d-lgo.5.1).
/** What the rounding plan needs of a sales invoice: its priced lines, and the shipping and order-discount lines the builder adds as they are. Shared by the builder and the pre-flight so both see the same document. */
export function salesInvoiceRoundingInput(data: InvoiceData): Omit<XeroRoundingPlanInput, 'account' | 'rateOf' | 'what'> {
  const extraLines: XeroTotalLine[] = []
  if (connectorEmitsShipping(data)) extraLines.push({ quantity: 1, unitAmount: data.shippingAmount, taxType: data.shippingTaxType })
  if (connectorEmitsDiscount(data)) {
    const parts = discountPartsOf(data)
    if (parts) for (const part of parts) extraLines.push({ quantity: 1, unitAmount: -part.amount, taxType: part.taxType })
    else extraLines.push({ quantity: 1, unitAmount: -data.discountAmount, taxType: data.discountTaxType })
  }
  return { lines: data.lines, extraLines, lineAmountsIncludeTax: Boolean(data.lineAmountsIncludeTax), orderTotal: data.orderTotal ?? null, ...(data.orderTotalRequired ? { orderTotalRequired: true } : {}) }
}

export function buildSalesInvoicePayload(
  data: InvoiceData,
  status: string,
  contactId: string,
  droppedItemCodes: Set<string>,
  /** The organisation's base currency. REQUIRED: whether a missing CurrencyRate is allowed depends on it (o3d-q0x56.3). */
  baseCurrency: string,
  /** The Rounding account the unitdp=4 penny posts to (setting `xero_rounding_difference_account`); required only when the lines need one. */
  roundingAccount?: string | null,
  /** The effective rate of a Xero tax type, to predict the document's total with tax; needed only when the lines need a rounding adjustment. */
  taxRateOf?: XeroTaxRateOf,
): Record<string, unknown> {
  // o3d-q0x56.3: decided FIRST, before any payload is built. A foreign invoice with no usable IMS rate THROWS, so Xero is never left to apply
  // its XE.com day rate. A base-currency invoice with no rate omits the field, unchanged.
  const xeroCurrencyRate = xeroCurrencyRateOrRefuse({
    currency: data.currency,
    baseCurrency,
    rateToBase: data.currencyRateToBase,
    what: `Sales invoice ${data.invoiceNumber ?? '(no number)'}`,
  })
  // Xero requires a TaxType on every line item, and there is NO default: a line that arrives without one is
  // refused rather than posted on "NONE" (No VAT), which on a VAT-bearing sale silently books the VAT outside the
  // return. An explicit NONE is accepted only on a line naming why it carries no tax. See
  // lib/domain/accounting/sales-document-tax-types.ts. Thrown here so a direct caller of the builder cannot
  // produce a payload either; `prepareSalesInvoicePayload` asks first so nothing is created in Xero.
  const taxTypeRefusal = salesDocumentTaxTypeRefusal(`Sales invoice ${data.invoiceNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) throw new XeroSalesDocumentTaxTypeError(taxTypeRefusal)

  // Build line items. Xero takes a per-line discount on a sales invoice (ACCREC) as either
  // `DiscountAmount` (absolute) or `DiscountRate` (a percentage) — we send the amount, so the generic
  // per-line `discountAmount` crosses the boundary without a lossy conversion. Only this connector
  // knows about the target system's discount representation.
  // THE COUPON DISCOUNT SHAPE (invoice recorded in it): a line's discount is its own negative line on the discount account, the goods line is sent gross, the tax unchanged.
  // Decided from the shape recorded on the invoice, never from a setting read here.
  const couponShape = data.couponDiscountToAccount === true
  if (couponShape && (data.discountAccountCode ?? '').trim() === '') {
    throw new XeroCouponDiscountShapeError(`Sales invoice ${data.invoiceNumber ?? '(no number)'} was built to post its coupon discount on the discount account, but no discount account came with it. Nothing was sent.`)
  }
  const couponSplits = couponShape
    ? planCouponDiscountLines({
        lines: data.lines, inclusive: Boolean(data.lineAmountsIncludeTax), discountAccountCode: data.discountAccountCode as string, rateOf: taxRateOf,
        what: `Sales invoice ${data.invoiceNumber ?? '(no number)'}`,
      })
    : []
  const splitByLine = new Map(couponSplits.map((s) => [s.lineIndex, s] as const))
  const lineItems = data.lines.map((line: InvoiceLine, lineIndex: number) => {
    const xeroLine: Record<string, unknown> = {
      Description: line.description,
      ...xeroUnitDpFields(line.quantity, line.unitAmount),
      AccountCode: line.accountCode,
      TaxType: line.taxType,
    }
    if (line.itemCode && !droppedItemCodes.has(line.itemCode)) xeroLine.ItemCode = line.itemCode
    // A split line is sent gross, with only the discount that is not the coupon's (one added by hand) netted on it.
    const keptDiscount = splitByLine.has(lineIndex) ? splitByLine.get(lineIndex)!.keptDiscount : line.discountAmount
    if (keptDiscount && keptDiscount > 0) {
      // DiscountAmount, NOT DiscountRate. Xero accepts either on an ACCREC line, and the rate is a
      // percentage it stores to 2dp — so converting an absolute discount into one is lossy in exactly
      // the direction that loses money: £0.01 off a £1,000.00 line is 0.001%, which rounds to 0.00 and
      // was dropped entirely, posting £1,000.00 for a £999.99 order. It went unnoticed while the same
      // coupon was ALSO being sent as an order-level line (o3d-y14) — that duplicate happened to make
      // small discounts land, while double-counting every normal one. Sending the amount Woo actually
      // allocated removes the conversion, and with it the whole class of rounding drift.
      xeroLine.DiscountAmount = Math.round(keptDiscount * 100) / 100
    }
    return xeroLine
  })

  // The coupon discount lines follow the goods lines (the first `data.lines.length` items stay the IMS lines, in order).
  for (const split of couponSplits) lineItems.push(split.discountLine)

  // Add shipping as separate line item. When the caller supplies a
  // shippingTaxType (e.g. the order has a VAT rate), use it so shipping is
  // taxed at the same rate as the products. There is no fallback: no type refuses (above).
  if (connectorEmitsShipping(data)) {
    lineItems.push({
      Description: data.shippingDescription ?? 'Shipping',
      Quantity: 1,
      UnitAmount: data.shippingAmount,
      AccountCode: data.shippingAccountCode,
      TaxType: data.shippingTaxType,
    })
  }

  // Add order-level discount as negative line item. Use the caller-supplied
  // tax type (matching the order's VAT rate) so the discount reduces the
  // taxable base correctly. No fallback: an omitted type refuses (above).
  if (connectorEmitsDiscount(data)) {
    // An order whose discount tax was apportioned across its line rates sends one negative line per tax code (the same discount account), so the ledger's VAT per rate is the order's.
    // Without parts: the single line at the order's header code, as ever.
    const parts = discountPartsOf(data)
    if (parts) {
      for (const part of parts) {
        lineItems.push({ Description: 'Order discount', Quantity: 1, UnitAmount: -part.amount, AccountCode: data.discountAccountCode, TaxType: part.taxType })
      }
    } else {
      lineItems.push({
        Description: 'Order discount',
        Quantity: 1,
        UnitAmount: -data.discountAmount,
        AccountCode: data.discountAccountCode,
        TaxType: data.discountTaxType,
      })
    }
  }

  // The difference a 4dp unit price makes to Xero's total WITH tax, posted on its own untaxed line so every line keeps its real quantity (see write-path.ts). Throws when it cannot be reconciled.
  const roundingLine = planXeroRoundingLine({ ...salesInvoiceRoundingInput(data), account: roundingAccount, rateOf: taxRateOf, what: `Sales invoice ${data.invoiceNumber ?? '(no number)'}` })
  if (roundingLine) lineItems.push(roundingLine)
  assertXeroLineQuantitiesKept(data.lines, lineItems)

  // DueDate is mandatory for AUTHORISED invoices in Xero. Fall back to the
  // invoice date (same-day payment) if the caller didn't supply one.
  const dueDate = data.dueDate || data.date

  const invoice: Record<string, unknown> = {
    Type: 'ACCREC',
    Contact: { ContactID: contactId },
    InvoiceNumber: data.invoiceNumber,
    Date: data.date,
    DueDate: dueDate,
    LineItems: lineItems,
    // Tell Xero whether the per-line UnitAmount values are tax-inclusive so
    // it computes the net/tax correctly. IMS stores gross prices when the
    // user toggles "prices include VAT" on the order.
    LineAmountTypes: data.lineAmountsIncludeTax ? 'Inclusive' : 'Exclusive',
    Status: status,
    CurrencyCode: data.currency,
  }
  // Stamp the IMS rate on the invoice so Xero doesn't apply its own daily XE
  // rate (which drifts from IMS by 1–3 %). Same direction as fxRateToBase: sent as is, 6 dp.
  if (xeroCurrencyRate != null) invoice.CurrencyRate = xeroCurrencyRate
  if (data.reference) invoice.Reference = data.reference

  return invoice
}

/**
 * The erasure gate on the contact, asked IMMEDIATELY before the contact is looked up or created (the round trip that can create
 * a contact in Xero): the processor passes a function that re-reads the erasure state, and what it returns REPLACES the name
 * and email on the payload. A refusal (the state cannot be read) stops the post before anything is created.
 */
export type ContactGate = () => Promise<{ ok: true; contactName: string; contactEmail: string | undefined } | { ok: false; error: string }>

async function prepareSalesInvoicePayload(
  data: InvoiceData,
  status: string,
  opts?: { customerId?: string; contactId?: string; contactGate?: ContactGate },
): Promise<{ success: true; invoice: Record<string, unknown> } | { success: false; error: string }> {
  // BEFORE every round trip, and before the base-currency read: a line with no decided tax type leaves no trace in Xero.
  const taxTypeRefusal = salesDocumentTaxTypeRefusal(`Sales invoice ${data.invoiceNumber ?? '(no number)'}`, data)
  if (taxTypeRefusal) return { success: false, error: taxTypeRefusal }

  // o3d-q0x56.3: BEFORE the contact and item round trips, which create things in Xero. A foreign invoice with no usable rate leaves no trace.
  const baseCurrency = await getBaseCurrencyCode()
  const rateProblem = foreignCurrencyRateProblem({
    currency: data.currency, baseCurrency, rateToBase: data.currencyRateToBase, what: `Sales invoice ${data.invoiceNumber ?? '(no number)'}`,
  })
  if (rateProblem) return { success: false, error: rateProblem }
  const rounding = await resolveUnitDpRoundingAccount({ ...salesInvoiceRoundingInput(data), what: `Sales invoice ${data.invoiceNumber ?? '(no number)'}` })
  if (!rounding.ok) return { success: false, error: rounding.error }

  // The coupon discount shape needs the stored tax-rate list to prove the tax unchanged (also for a tax-inclusive document): asked BEFORE any round trip that creates something.
  let couponShapeRateOf: XeroTaxRateOf | undefined
  if (data.couponDiscountToAccount === true && data.lines.some(lineTakesDiscountShape)) {
    const rates = await loadStoredXeroRateOf()
    if (!rates.ok) return { success: false, error: `Sales invoice ${data.invoiceNumber ?? '(no number)'} cannot be posted with its coupon discount on the discount account: ${rates.error} Nothing was sent.` }
    couponShapeRateOf = rates.rateOf
    // Planned once here as well, so a tax type whose rate is not known refuses before the contact and item round trips.
    try {
      planCouponDiscountLines({ lines: data.lines, inclusive: Boolean(data.lineAmountsIncludeTax), discountAccountCode: (data.discountAccountCode ?? '').trim() || 'unset', rateOf: rates.rateOf, what: `Sales invoice ${data.invoiceNumber ?? '(no number)'}` })
    } catch (error) {
      if (isXeroCouponDiscountShapeError(error)) return { success: false, error: error.message }
      throw error
    }
  }

  // Find or create the contact
  let contactName = data.contactName
  let contactEmail = data.contactEmail
  if (opts?.contactGate) {
    const gated = await opts.contactGate()
    if (!gated.ok) return { success: false, error: gated.error }
    contactName = gated.contactName
    contactEmail = gated.contactEmail
  }
  const contactResult = opts?.contactId ? { success: true, contactId: opts.contactId } : await findOrCreateContact(contactName, contactEmail, false, { customerId: opts?.customerId })
  if (!contactResult.success || !contactResult.contactId) {
    return { success: false, error: `Contact error: ${contactResult.error}` }
  }

  // Pre-create any items that don't exist in Xero yet. Deduplicate by code to
  // avoid redundant API calls when the same SKU appears on multiple lines.
  const itemCodes = new Set<string>()
  const droppedItemCodes = new Set<string>()
  for (const line of data.lines) {
    if (!line.itemCode || itemCodes.has(line.itemCode)) continue
    itemCodes.add(line.itemCode)
    const itemName = line.itemName ?? line.description ?? line.itemCode
    const result = await findOrCreateItem(line.itemCode, itemName, line.accountCode)
    if (!result.success) {
      // Non-fatal: drop the ItemCode from this line and fall back to a plain
      // description-only line so the invoice still goes through.
      droppedItemCodes.add(line.itemCode)
    }
  }

  // Validate that every product line has an account code — Xero rejects the
  // whole invoice with "Account code or ID must be specified" if any line is
  // missing one. Bail out early with a clear error instead of making a bad
  // API call.
  for (const line of data.lines) {
    if (!line.accountCode) {
      return {
        success: false,
        error: line.noTaxKind === 'gift-card-no-tax'
          ? `Line "${line.description}" sells a gift card and has no liability account. Set Gift Card Sales (gift cards sold) (${GIFT_CARD_SOLD_ACCOUNT_SETTING}) in the account mapping of the Xero integration settings; a gift card is never posted to Sales.`
          : `Line "${line.description}" is missing a sales account code. Configure Account Mapping → Sales Revenue in the Xero integration settings.`,
      }
    }
  }

  try {
    return {
      success: true,
      invoice: buildSalesInvoicePayload(data, status, contactResult.contactId, droppedItemCodes, baseCurrency, rounding.account, rounding.rateOf ?? couponShapeRateOf),
    }
  } catch (error) {
    if (isXeroForeignCurrencyRateError(error) || isXeroSalesDocumentTaxTypeError(error) || isXeroCouponDiscountShapeError(error)) return { success: false, error: error.message }
    throw error
  }
}

/**
 * Create a sales invoice (ACCREC) in Xero.
 *
 * Before posting, any line with an `itemCode` is pre-checked against Xero's
 * Items endpoint — missing items are auto-created so that invoices for new
 * products don't fail with "item not found". If item creation fails (e.g.
 * Xero name collision on a different code) the line still posts, just
 * without ItemCode, so the invoice itself is not blocked.
 */
export async function pushSalesInvoice(
  data: InvoiceData,
  status: string = 'AUTHORISED',
  opts?: { idempotencyKey?: string; customerId?: string; /** The Xero contact to post to, when the caller already resolved it (store-credit settlement checked a credit note against THIS contact), so the invoice and the check cannot disagree. */ contactId?: string; beforePost?: BeforeRemoteWrite; contactGate?: ContactGate; onCouponTotalsMismatch?: CouponTotalsMismatchHook },
): Promise<{ success: boolean; invoiceId?: string; invoiceNumber?: string; total?: number; externalRevisionAt?: Date | null; error?: string }> {
  const prepared = await prepareSalesInvoicePayload(data, status, opts)
  if (!prepared.success) return prepared

  // AFTER preparation, and evaluated INSIDE the request rather than in front of it. Both halves are
  // load-bearing: after, because preparation is the unbounded part and a check in front of it is a
  // check about a moment that has passed; inside, because token resolution, the rate-limit budget wait
  // and the retry ladder all happen after this line and before the socket.
  //
  // The options are rebuilt rather than forwarded: `xeroPost` takes an idempotency key and nothing
  // else, and a hook that reached the transport layer as an argument would be a hook nobody can
  // account for. The precondition reaches the transport as AMBIENT SCOPE instead, which is what lets
  // it be evaluated at the wire without appearing in any transport signature.
  const res = await withSalesInvoiceAuthorization(opts?.beforePost, () =>
    xeroPost<XeroInvoiceResponse>('Invoices', prepared.invoice, { idempotencyKey: opts?.idempotencyKey }),
  )
  if (!res.ok || !res.data?.Invoices?.length) {
    return { success: false, error: res.error ?? 'Failed to create invoice' }
  }

  const inv = res.data.Invoices[0]
  await reportCouponTotals(data, prepared.invoice, inv, opts?.onCouponTotalsMismatch)
  return {
    success: true,
    invoiceId: inv.InvoiceID,
    invoiceNumber: inv.InvoiceNumber,
    total: inv.Total,
    externalRevisionAt: xeroDocumentRevisionAt(inv),
  }
}

export async function updateSalesInvoice(
  accountingInvoiceId: string,
  data: InvoiceData,
  status: string = 'AUTHORISED',
  opts?: { idempotencyKey?: string; customerId?: string; /** The Xero contact to post to, when the caller already resolved it (store-credit settlement checked a credit note against THIS contact), so the invoice and the check cannot disagree. */ contactId?: string; beforePost?: BeforeRemoteWrite; contactGate?: ContactGate; onCouponTotalsMismatch?: CouponTotalsMismatchHook },
): Promise<{ success: boolean; invoiceId?: string; invoiceNumber?: string; total?: number; externalRevisionAt?: Date | null; error?: string }> {
  const prepared = await prepareSalesInvoicePayload(data, status, opts)
  if (!prepared.success) return prepared

  // Accepted here too, and for the same reason, even though the number fence does not use it: this
  // path addresses a document by the id IMS recorded from the create's own response, so it is not
  // fenced on the number. A caller with a precondition of its own must still be able to prove it at
  // the instant of the write rather than before the preparation calls.
  const res = await withSalesInvoiceAuthorization(opts?.beforePost, () =>
    xeroPost<XeroInvoiceResponse>(`Invoices/${accountingInvoiceId}`, prepared.invoice, { idempotencyKey: opts?.idempotencyKey }),
  )
  if (!res.ok || !res.data?.Invoices?.length) {
    return { success: false, error: res.error ?? 'Failed to update invoice' }
  }

  const inv = res.data.Invoices[0]
  await reportCouponTotals(data, prepared.invoice, inv, opts?.onCouponTotalsMismatch)
  return {
    success: true,
    invoiceId: inv.InvoiceID,
    invoiceNumber: inv.InvoiceNumber,
    total: inv.Total,
    externalRevisionAt: xeroDocumentRevisionAt(inv),
  }
}
