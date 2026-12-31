/**
 * QUEUEING THE ACCOUNTING SALES INVOICE OF A SALES ORDER, out of app/actions/sales.ts so that order creation in this folder (order-creation.ts) can use it. It is not a server action:
 * every caller has made its own permission check, and it must not be re-exported from a 'use server' module.
 */
import { businessDateYmd } from '@/lib/business-date'
import { readWarrantySettings } from '@/lib/domain/accounting/warranty-coupons'
import { originalSalesInvoiceDay, salesInvoiceUpdateDateDecision } from '@/lib/domain/accounting/document-date'
import { readPostedSalesInvoiceDate } from '@/lib/domain/accounting/posted-invoice-date'
import { assertNoPendingDeletion } from '@/lib/domain/accounting/document-delete-pending'
import { db } from '@/lib/db'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { getSettingValue } from '@/lib/settings-store'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { queueAccountingSync, queueAccountingSyncTxWithOutcome, getAccountingSettings, isAccountingSyncTypeEnabledFor, asRoutableAccountingConnector } from '@/lib/accounting'
import { postingIsOwed, reportPostingNotQueued } from '@/lib/domain/accounting/enqueue-outcome'
import { recordAccountingPostingRefusal, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { rateBinding, resolveSalesLineTaxType } from '@/lib/accounting/reverse-charge'
import { COUPON_DISCOUNT_PAYLOAD_KEY, isAbandonedInvoiceRow, orderTakesCouponDiscountShape, payloadHasCouponDiscountShape, readCouponDiscountShapeEffective, resolveOrderCouponShape } from '@/lib/domain/accounting/coupon-discount-shape'
import { multiComponentTaxRateNames } from '@/lib/accounting/multi-component-warning'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { EU_VAT_TREATMENT_PAYLOAD_KEY, isStoredUntaxedFee, type TreatablePayload } from '@/lib/domain/accounting/eu-vat-treatment'
import { currentRegimePolicy } from '@/lib/domain/accounting/eu-vat-regime-policy'
import { storedDestinationFacts, treatStampedOrderInvoice, stampedInvoiceIsBuiltAsItStands, withStampedGiftCards } from '@/lib/domain/sales/stamped-order-treatment'
import { treatImportedOrderUpdate } from '@/lib/domain/sales/imported-order-invoice-treatment'
import { invoicedGiftCardsOnUpdate } from '@/lib/domain/sales/invoiced-gift-card-update'
import { giftCardLinesProblem, giftCardSoldAccountCode } from '@/lib/domain/accounting/gift-card-sold-account'
import { toDecimal } from '@/lib/domain/math/decimal'
import { usableStoredFxRate } from '@/lib/currencies/stored-document-rate'
import { loadExportOrderZeroRate } from '@/lib/tax/export-order-zero-rate'
import { NO_TAX_TYPE, connectorEmitsDiscount, connectorEmitsShipping, droppedExtraMapping, findSalesDocumentTaxTypeProblems, isNoTaxType } from '@/lib/domain/accounting/sales-document-tax-types'
import { SalesInvoiceDoesNotReconcileError, SalesInvoiceOriginalDateUnknownError, SalesInvoiceExtraNotMappedError, SalesInvoiceDiscountSplitError, SalesInvoiceDiscountSplitTaxCodeError, SalesInvoicePostedCodesAmbiguousError, SalesInvoiceReverseChargeSwapNotSetError, SalesInvoiceExtraWithoutTaxCodeError, SalesInvoiceUncertainGiftCardError, SalesInvoiceTreatmentRefusedError, SalesInvoiceEuTreatmentError, SalesInvoiceGiftCardError, reverseChargeSwapMissing, assertInvoiceQueuedOrNotOwed, invoiceReconciliationProblem } from '@/lib/domain/sales/sales-invoice-reconciliation'
import { LEDGER_STANDING_SELECT } from '@/lib/domain/accounting/ledger-standing'
import { storedAmountsIncludeVat } from '@/lib/domain/sales/sales-order-vat-basis'
import { isManualOrder } from '@/lib/domain/sales/manual-order'
import { refreshedDiscountSplit } from '@/lib/domain/sales/discount-tax-split-codes'
import { parseRetiredCodes, RETIRED_CODES_SETTING, validLiveCodes } from '@/lib/tax/retired-tax-code-guard'
import { postedCodesAmbiguityRefusal, postedDiscountTaxType, postedHeaderDiscountTaxType, postedLineTaxType, readPostedInvoiceRecord, updateLineTaxType, postedShippingTaxType } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { discountSplitEntryTaxType, discountSplitTaxCodeRefusal, invoiceDiscountParts, parseDiscountTaxSplit, type DiscountTaxSplitEntry } from '@/lib/domain/sales/discount-tax-split'
import { resolveSalesInvoiceNumberForPost } from '@/lib/domain/accounting/sales-invoice-number'
import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'
import { queueSalesInvoiceUpdateForExistingAccountingInvoice } from '@/lib/domain/sales/sales-invoice-update-sync'
import { Prisma } from '@/app/generated/prisma/client'
import { roundDecimalNumber } from '@/lib/domain/sales/sales-order-write-model'

/**
 * Queue the accounting sales invoice for an existing SalesOrder. Used when a
 * draft order is finalised (DRAFT → PENDING_PAYMENT / PROCESSING / etc.) — the
 * invoice was skipped at creation time and must now be sent to Xero.
 *
 * Safe to call multiple times. Once the connector has returned an external
 * invoice id, IMS cannot mutate that accounting document through this create
 * queue; attempts are logged so post-push changes are not silently dropped.
 */
export async function queueSalesInvoiceForOrder(id: string, options?: { checkOnly?: boolean; client?: typeof db; enqueueInTx?: boolean; updateInTx?: boolean; onUpdateOutcome?: (outcome: { queued: boolean; reason?: string }) => void; /** Staff had the invoice built again (invoice-rebuild.ts): a first invoice under a posting key of its own, keeping the number and date of the row it replaces. */ rebuild?: { keySuffix: string; invoiceNumber: string | null; date: string | null } }): Promise<void> {
  // `client` is the creating transaction when the order is not committed yet (the pre-commit reconciliation of a live order).
  const reader = options?.client ?? db
  const so = await reader.salesOrder.findUnique({
    where: { id },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      currency: true,
      fxRateToBase: true,
      customerName: true,
      customerEmail: true,
      shippingForeign: true,
      shippingBase: true,
      taxRateName: true,
      taxRatePercent: true,
      pricesIncludeVat: true,
      shippingAddress: true,
      billingAddress: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      discountAmount: true,
      discountTaxSplit: true,
      totalForeign: true,
      // Accepted on the WooCommerce rounding allowance: every invoice built for it must total the order (plus its store credit, which the document states in full).
      ledgerTotalPinned: true,
      storeCreditForeign: true,
      accountingInvoiceId: true,
      // The EU VAT stamp of an order made here, with what its invoice is treated from.
      euVatRegime: true,
      euVatLineAccount: true,
      euVatRegimeStampedAt: true,
      euVatRegimeBasis: true,
      taxForeign: true,
      // An erased order's addresses are gone, and a delivered one's can no longer be edited: what a stamped order's delivery country is judged by.
      status: true,
      erasedAt: true,
      // A webshop order: its first invoice takes the date of the payment and the coupon-discount shape an imported order's would.
      cartCheckout: { select: { id: true, couponCodes: true, frozenQuote: true } },
      paidAt: true,
      // The invoice's document date is the storefront creation day (else the stamp written when the first post went out): an UPDATE keeps it.
      externalCreatedAt: true,
      invoicedAt: true,
      // o3d-j625 r3 (Codex HIGH 2): and whose invoice it is, for the UPDATE arm below — the id survives a
      // connector switch and the chart cannot speak for it.
      accountingInvoiceConnector: true,
      invoiceNumber: true,
      lines: {
        select: {
          sku: true,
          description: true,
          qty: true,
          unitPriceBase: true,
          unitPriceForeign: true,
          discountAmount: true,
          // The part of the line discount that came from a coupon, recorded at import: an update of a coupon-shaped invoice moves only this part.
          couponDiscountAmount: true,
          totalForeign: true,
          taxForeign: true,
          wclcFeeKind: true,
          giftCard: true,
          productId: true,
          taxRateId: true,
          taxRate: {
            select: {
              accountingTaxType: true,
              reverseCharge: true,
              name: true,
              isCompound: true,
              components: { where: { active: true }, select: { id: true }, take: 1 },
            },
          },
        },
      },
    },
  })
  if (!so) return
  const settings = await getAccountingSettings()
  if (!settings.syncEnabled) return
  const roundToOrderTotal = (await getSettingValue('xero_round_to_order_total_enabled')) === 'true'
  if (reverseChargeSwapMissing(so.lines, settings.reverseChargeSalesTaxType)) throw new SalesInvoiceReverseChargeSwapNotSetError(so.currency)
  const multiComponentRateNames = multiComponentTaxRateNames(so.lines)
  if (multiComponentRateNames.length > 0 && !options?.checkOnly) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'sales_invoice_tax_components_not_pushed',
      tag: 'accounting',
      level: 'WARNING',
      description: `Multi-component tax rates on this order will post to the accounting system as a single TaxType: ${multiComponentRateNames.join(', ')}. Configure the equivalent TaxComponents on the accounting side or the per-component breakdown will not appear on the VAT return.`,
      metadata: { taxRateNames: multiComponentRateNames },
    })
  }

  const { getNumberingFormats } = await import('@/app/actions/company')
  // Every caller has made its own permission check, and some have no user session (a webshop checkout); the formats are not sensitive.
  const numbering = await getNumberingFormats({ internalBypassToken: INTERNAL_ACTION_BYPASS })
  const manualPrefix = numbering.inv_prefix
  const orderNumber = getSalesOrderReference(so)

  const orderDefaultRate = so.taxRateName
    ? await reader.taxRate.findFirst({
        where: { name: so.taxRateName, active: true },
        select: { id: true, accountingTaxType: true },
      })
    : null
  const orderDefaultTaxType = orderDefaultRate?.accountingTaxType ?? null

  const vatPct = Number(so.taxRatePercent ?? 0)
  // (An order whose gross prices have no header rate never gets here: createSalesOrder refuses it and updateSalesOrderStatus refuses to finalise a stored one.)
  // The basis of the stored amounts, not the display flag (see storedAmountsIncludeVat): a WooCommerce order is net whatever the store shows.
  const lineAmountsIncludeTax = storedAmountsIncludeVat(so) && vatPct > 0

  // Shipping is stored NET on the SalesOrder. Reconstruct gross when
  // sending inclusive so Xero calculates the correct tax.
  const shippingNetForeign = Number(so.shippingForeign ?? 0)
  const shippingSendForeign = lineAmountsIncludeTax
    ? roundDecimalNumber(toDecimal(shippingNetForeign).mul(toDecimal(1).add(vatPct)), 4)
    : shippingNetForeign

  // `discountAmount` is stored in the same inclusive/exclusive convention as
  // the order (matching WC import), so it can be passed through directly.
  const discountForeign = roundDecimalNumber(so.discountAmount ?? 0, 2)

  // An order whose discount tax was apportioned across its line rates posts the discount as one negative line PER tax code (same account), so the ledger's VAT per rate is the order's: the single
  // header-rate line would put the discount's VAT on the wrong rate. `discountAmount` stays the document's total; an order priced the header-rate way carries no parts and posts as before.
  // Each group's code is read from its rate now (refreshedDiscountSplit), as the goods lines' codes are and as the finalisation check reads it, so the two cannot disagree.
  const storedDiscountSplit = discountForeign > 0 ? parseDiscountTaxSplit(so.discountTaxSplit) : null
  const discountSplit = storedDiscountSplit ? await refreshedDiscountSplit(reader, storedDiscountSplit) : null
  // AN UPDATE OF A POSTED INVOICE KEEPS ITS POSTED CODES (owner ruling: a later remap only affects new invoices). Each line whose VAT rate the posted record names is sent on the code that rate's lines were posted
  // on; a new rate, a line with no rate and the no-tax fee take the current code. The same for the discount's per-rate parts, the single header-rate discount and shipping. With no usable record (none, an update in
  // flight, an unreadable one) every code is the current one, as before, and the update writes an activity WARNING saying so (below). A first post has no accounting invoice id and reads nothing.
  const postedRecord = so.accountingInvoiceId ? await readPostedInvoiceRecord(reader, so.id, so.accountingInvoiceId, { reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType, allowPendingUpdate: true }) : null
  let posted = postedRecord?.codes ?? null
  // AN EXPORT WITH NO ORDER VAT (lib/tax/export-order-zero-rate.ts): shipping and the header discount would go out with no code, or on "No VAT", and be refused; they take the zero-rated output rate the goods are on.
  const exportZeroRate = shippingSendForeign > 0 || discountForeign > 0
    ? await loadExportOrderZeroRate(reader, so, {
        orderDefaultTaxType,
        // The code each goods line is SENT on (the posted one on an update).
        lineTaxType: (l) => updateLineTaxType(posted, l.taxRateId, resolveSalesLineTaxType({ baseTaxType: l.taxRate?.accountingTaxType ?? orderDefaultTaxType, reverseCharge: l.taxRate?.reverseCharge, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType })),
      })
    : null
  // The rate shipping's code is read from.
  const shippingRate = exportZeroRate && shippingSendForeign > 0 ? exportZeroRate : orderDefaultRate
  // The reason the update falls back to the current codes (the warning's), when it does.
  let postedFallbackReason: string | null = postedRecord && posted === null ? (postedRecord.reason ?? 'no-record') : null
  // THE POSTED CODES THIS BUILD WOULD KEEP: those of the lines' rates the record names, shipping and the header discount (only while the default rate is the one they were read from), and the discount parts of the split.
  // A kept code the tenant has since ARCHIVED (the organisation-specific codes of the active Xero tenant, as the retired-code guard reads them) would be refused by the ledger, and one a tax re-key RETIRED is refused by the
  // retired-code guard at the enqueue (so every retry would rebuild the same refused payload): either way the update falls back to the current codes, with the warning.
  if (posted) {
    const defaultRateId = orderDefaultRate?.id ?? null
    const keptCodes = new Set<string>()
    for (const l of so.lines) { const code = postedLineTaxType(posted, l.taxRateId); if (code) keptCodes.add(code) }
    for (const code of [postedShippingTaxType(posted, shippingRate?.id ?? null), postedHeaderDiscountTaxType(posted, exportZeroRate?.id ?? defaultRateId), ...(storedDiscountSplit ?? []).map((entry) => postedDiscountTaxType(posted, entry, defaultRateId))]) if (code) keptCodes.add(code)
    const kept = [...keptCodes]
    const retired = parseRetiredCodes((await reader.setting.findUnique({ where: { key: RETIRED_CODES_SETTING }, select: { value: true } }))?.value)
    if (kept.some((code) => Object.prototype.hasOwnProperty.call(retired, code))) { posted = null; postedFallbackReason = 'retired-code' }
    // The archive check only runs when the active tenant's tax list is known: with no stored tenant nothing can be said about a code, and the posted code stays.
    else if (kept.length > 0 && await reader.accountingToken.findUnique({ where: { connector: 'xero' }, select: { tenantId: true } })) {
      const live = await validLiveCodes(reader as never, kept)
      if (kept.some((code) => !live.has(code) && !isNoTaxType(code))) { posted = null; postedFallbackReason = 'archived-code' }
    }
  }
  // A record that names no line's rate (an older WooCommerce invoice, a scheme-retyped one) cannot keep any line's code: flagged like a missing record, though the update still builds.
  if (posted && posted.lineCodeByRateId.size === 0 && so.lines.some((l) => l.taxRateId && !isStampedGiftCardLine(so.euVatRegimeBasis, l))) postedFallbackReason = 'record-names-no-line-rates'
  const postedAmbiguity = postedCodesAmbiguityRefusal(posted, [...so.lines.map((l) => l.taxRateId), ...(storedDiscountSplit ?? []).map((entry) => entry.taxRateId)])
  if (postedAmbiguity) throw new SalesInvoicePostedCodesAmbiguousError(postedAmbiguity, so.currency)
  // Gift cards the posted invoice carried stay on No VAT, lines and their share of a split discount (lib/domain/sales/invoiced-gift-card-update.ts).
  const giftCards = await invoicedGiftCardsOnUpdate(reader, so)
  const partTaxTypeOf = (entry: DiscountTaxSplitEntry) => postedDiscountTaxType(posted, entry, orderDefaultRate?.id ?? null) ?? discountSplitEntryTaxType(entry, { orderDefaultTaxType, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType })
  const discountPartsOrNull = discountSplit
    ? invoiceDiscountParts({
        split: discountSplit,
        lineAmountsIncludeTax,
        totalAmount: discountForeign,
        taxTypeOf: partTaxTypeOf,
      })
    : []
  if (discountPartsOrNull === null) throw new SalesInvoiceDiscountSplitError(discountForeign, so.currency)
  // A group with no tax code would reach the sync processor and be refused there ("NOTHING WAS SENT"): refused here, so the create, edit or finalisation that queues it is rolled back with a reason.
  // The same rule the save and the finalisation ask first (discountSplitTaxCodeRefusalFor); this is the backstop under the order's own transaction.
  const discountSplitCodeRefusal = discountSplit ? discountSplitTaxCodeRefusal(discountSplit.filter((entry) => !giftCards.isCardDiscountGroup(entry) && postedDiscountTaxType(posted, entry, orderDefaultRate?.id ?? null) === null), { orderDefaultTaxType, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType }, 'invoice') : null
  if (discountSplitCodeRefusal) throw new SalesInvoiceDiscountSplitTaxCodeError(discountSplitCodeRefusal, so.currency)
  const discountParts = discountPartsOrNull

  // o3d-k26m.1: prefer the number already recorded on the order over one derived here. See
  // lib/domain/accounting/sales-invoice-number.ts — the create is an upsert on InvoiceNumber, so
  // two routes deriving two numbers for one order post two documents.
  // A rebuilt invoice keeps the number of the row it replaces, whatever the settings would derive today.
  const { invoiceNumber: accountingInvoiceNumber } = options?.rebuild?.invoiceNumber
    ? { invoiceNumber: options.rebuild.invoiceNumber }
    : resolveSalesInvoiceNumberForPost({
        persistedInvoiceNumber: so.invoiceNumber,
        fallbackPrefix: manualPrefix,
        orderReference: orderNumber,
      })

  // A first post is dated today; an UPDATE of a posted invoice keeps the date the invoice already has: the date in the payload of the row that posted it, else the storefront creation day, else the stored stamp.
  // None readable: the update is refused (never today's date, which would move the invoice into the period of the edit).
  const postedPayloadDate = so.accountingInvoiceId ? await readPostedSalesInvoiceDate(reader, so.id, so.accountingInvoiceId) : null
  const documentDay = originalSalesInvoiceDay({ accountingInvoiceId: so.accountingInvoiceId, postedPayloadDate, externalCreatedAt: so.externalCreatedAt, invoicedAt: so.invoicedAt })
  // Refused only when the update would really be SENT. Under the enforced Xero hold the update is only recorded as a shadow (nothing is delivered), so it is recorded with today's date and
  // flagged `dateUnknown`, and the edit goes through: refusing it would block an edit that sends nothing, with no way out in IMS.
  // The decision is the facade's own (xeroProducerSeamVerdict: the chart's connector, the update type and a payload carrying the date it would send), and the facade refuses a `dateUnknown` payload that is not a shadow (a backstop).
  // The hold not enforced (legacy) sends only when the enqueue would not answer not-configured: Xero is the chart and the document's connector and the update type is switched on.
  const today = businessDateYmd(new Date())
  // A WEBSHOP ORDER'S first invoice is dated the day of the payment, as an imported one is dated the day of the shop order, not the day it was made.
  const firstWebshopInvoice = Boolean(so.cartCheckout) && !so.accountingInvoiceId
  const paidDay = firstWebshopInvoice && so.paidAt ? businessDateYmd(so.paidAt) : null
  let dateUnknown = false
  if (documentDay === null) {
    const typeEnabled = settings.connector === 'xero' ? await isAccountingSyncTypeEnabledFor('xero', 'SALES_INVOICE_UPDATE').catch(() => true) : false
    if (salesInvoiceUpdateDateDecision({ documentDay, today, chartConnector: settings.connector, documentConnector: so.accountingInvoiceConnector, typeEnabled }) === 'refuse') throw new SalesInvoiceOriginalDateUnknownError()
    dateUnknown = true
  }

  // Shipping and the single header discount keep the posted code only while the order's default rate is still the rate the record read it from (an edit that changes the header rate, or a WooCommerce zero-rated postage bound
  // to its own rate, takes the current code, as it always did).
  const shippingCurrentType = shippingRate?.accountingTaxType ?? undefined
  const shippingSentType = postedShippingTaxType(posted, shippingRate?.id ?? null) ?? shippingCurrentType
  const discountRate = exportZeroRate && discountForeign > 0 ? exportZeroRate : orderDefaultRate
  const discountCurrentType = discountRate?.accountingTaxType ?? undefined
  const discountSentType = postedHeaderDiscountTaxType(posted, discountRate?.id ?? null) ?? discountCurrentType
  const currentPartType = (rateId: string): string | null => {
    const entry = (discountSplit ?? []).find((e) => e.taxRateId === rateId)
    return entry ? discountSplitEntryTaxType(entry, { orderDefaultTaxType, reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType }) : null
  }

  // AN EDIT KEEPS THE INVOICE'S SHAPE (lib/domain/accounting/coupon-discount-shape.ts): an update of an invoice posted with its coupon discount on the discount account is built stamped, so the connector rebuilds it the same way
  // (each discounted line gross, its discount on the discount account) instead of netting the discount back into sales. Read from the order's own invoice rows, not the switch; an invoice shape that cannot be established leaves the
  // update unstamped and the poster refuses it (nothing is sent). An order that never carried the stamp reads two cheap rows and is built exactly as before.
  const updateCouponShape = so.accountingInvoiceId ? await resolveOrderCouponShape(reader as unknown as Parameters<typeof resolveOrderCouponShape>[0], so.id) : null
  // The same rule as the importer's, decided when the invoice is first queued; a later build reads back what was decided.
  let couponShaped = updateCouponShape?.shape === 'new'
  if (firstWebshopInvoice) {
    // The oldest row that was not abandoned: an abandoned one says nothing of the document that will stand.
    const rows = await reader.accountingSyncLog.findMany({
      where: { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: so.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { ...LEDGER_STANDING_SELECT, payload: true },
    })
    const queued = rows.find((row) => !isAbandonedInvoiceRow(row))
    couponShaped = queued
      ? payloadHasCouponDiscountShape(queued.payload)
      : orderTakesCouponDiscountShape({
          effective: await readCouponDiscountShapeEffective(reader),
          discountAccount: settings.discountAccount,
          hasStoreCredit: Number(so.storeCreditForeign ?? 0) > 0,
          // As priced, from the checkout: `discountStr` can be edited. They are coupons, as an order with store credit is not completed and the
          // quote refuses an unknown kind; a warranty code is told by the configured list, as the importer tells it.
          coupons: (so.cartCheckout?.couponCodes ?? []).map((code) => ({ code, kind: 'DISCOUNT' })),
          warrantyCodes: (await readWarrantySettings(reader)).codes,
          lines: so.lines.map((l) => ({
            quantity: Number(l.qty), unitAmount: Number(l.unitPriceForeign), discountAmount: Number(l.discountAmount ?? 0),
            couponDiscountAmount: l.couponDiscountAmount === null ? null : Number(l.couponDiscountAmount),
          })),
        })
  }
  // WHAT THE DOCUMENT MUST TOTAL. It states the full goods value: store credit used on the order is settled against it, not taken off it, and `totalForeign` is what is left after it.
  const documentTotal = toDecimal(so.totalForeign).add(toDecimal(so.storeCreditForeign ?? 0))
  const payload = {
    ...(couponShaped ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true as const } : {}),
    invoiceNumber: accountingInvoiceNumber,
    contactName: so.customerName ?? 'Unknown',
    contactEmail: so.customerEmail ?? undefined,
    // An UPDATE of a posted invoice keeps the ORIGINAL document date (an edit or a return-exchange on 2 Oct must not move a 30 Sep invoice into the next VAT period); see originalSalesInvoiceDay.
    date: paidDay ?? options?.rebuild?.date ?? documentDay ?? today,
    ...(dateUnknown ? { dateUnknown: true } : {}),
    currency: so.currency,
    // Stamp IMS's FX rate on the document so Xero doesn't apply
    // its own daily rate (which causes 1-3 % drift on multi-currency
    // invoices). Connector adapter inverts to the platform's convention.
    // o3d-q0x56.3: the order's STORED booked rate, or absent. A foreign document without one is refused at the enqueue and again at the connector.
    currencyRateToBase: usableStoredFxRate(so.fxRateToBase)?.toNumber(),
    reference: orderNumber,
    lines: so.lines.map((l) => {
      const qty = Number(l.qty)
      const discForeign = Number(l.discountAmount ?? 0)
      // Reverse-charge B2B: customer self-accounts, so we swap to the
      // configured reverse-charge accounting tax type (shared helper, same
      // logic as the credit-note path — see resolveSalesLineTaxType).
      // A FEE the shop charged no tax on is stored as a line with no product, no tax rate and no VAT (the WooCommerce importer's forced no-tax fee).
      // It is sent on the explicit no-tax code, naming why, as the importer's own invoice sends it: left to the fall-through it takes the order's TAXABLE
      // default code and the ledger adds VAT to a fee nobody charged VAT on. Derived from the stored line, so a clone carries it with the line.
      // A gift card is money owed, not a sale: the liability account on No VAT, never Sales (lib/domain/accounting/gift-card-sold-account.ts). One that carries VAT is refused below.
      const isCard = l.giftCard === true
      const isNoVatCard = isCard && Number(l.taxForeign ?? 0) <= 0.000001
      const isNoTaxFee = !isCard && isStoredUntaxedFee(l)
      const currentLineTaxType = resolveSalesLineTaxType({
        baseTaxType: l.taxRate?.accountingTaxType ?? orderDefaultTaxType,
        reverseCharge: l.taxRate?.reverseCharge,
        reverseChargeSalesTaxType: settings.reverseChargeSalesTaxType,
      })
      const taxType = isNoTaxFee || isNoVatCard ? NO_TAX_TYPE : updateLineTaxType(posted, l.taxRateId, currentLineTaxType)
      // A POSTED code that is no longer the rate's current code is bound under the `posted…` key the retired-code guard never reads: the guard reads a binding as "the code this rate carries now" and would refuse a re-sent
      // posted code for a rate a re-key cleared, for ever. The reader (postedTaxCodesFromPayload) reads either key, so the next refund or update still finds the rate.
      const keptPostedCode = !isNoTaxFee && !isNoVatCard && taxType !== currentLineTaxType
      return {
        itemCode: l.sku ?? undefined,
        description: l.description ?? l.sku ?? 'Item',
        quantity: qty,
        unitAmount: Number(l.unitPriceForeign),
        accountCode: isCard ? (isNoVatCard ? giftCardSoldAccountCode(settings) : '') : settings.salesAccount,
        taxType,
        // The rate this line's code was read from (never sent), bound whenever the line has one, with the basis the code was derived on (a sales goods line): the enqueue guard checks a retired code is
        // still that rate's code and, for a rate a re-key cleared, that the type sent is the one this same derivation gives now. lib/tax/retired-tax-code-guard.ts.
        ...(isNoVatCard ? {} : keptPostedCode && l.taxRateId ? { postedFromRateId: l.taxRateId, postedFromRateBasis: 'sales_line' } : rateBinding(l.taxRateId, 'sales_line')),
        ...(isNoTaxFee ? { noTaxKind: 'fee-no-tax' as const } : isNoVatCard ? { noTaxKind: 'gift-card-no-tax' as const } : {}),
        discountAmount: discForeign > 0 ? discForeign : undefined,
        // Only on a coupon-shaped document built here: the part of the discount that is the coupon's, so a discount added by hand after import stays netted. A line that never recorded one is absent (its whole discount is the coupon's).
        ...(couponShaped && l.couponDiscountAmount !== null && l.couponDiscountAmount !== undefined ? { couponDiscountAmount: Number(l.couponDiscountAmount) } : {}),
      }
    }),
    shippingAmount: shippingSendForeign > 0 ? shippingSendForeign : undefined,
    shippingDescription: 'Shipping',
    shippingAccountCode: settings.shippingAccount || undefined,
    shippingTaxType: shippingSentType,
    ...(shippingSentType !== shippingCurrentType && shippingRate?.id ? { shippingPostedFromRateId: shippingRate.id, shippingPostedFromRateBasis: 'plain' } : rateBinding(shippingRate?.id, 'plain', 'shipping')),
    discountAmount: discountForeign > 0 ? discountForeign : undefined,
    discountAccountCode: settings.discountAccount || undefined,
    discountTaxType: discountSentType,
    ...(discountSentType !== discountCurrentType && discountRate?.id ? { discountPostedFromRateId: discountRate.id, discountPostedFromRateBasis: 'plain' } : rateBinding(discountRate?.id, 'plain', 'discount')),
    ...(discountParts.length > 0
      ? { discountParts: discountParts.map((part) => ({ amount: part.amount, taxType: part.taxType ?? undefined, ...(part.taxRateId && part.taxType !== (currentPartType(part.taxRateId) ?? undefined) ? { postedFromRateId: part.taxRateId, postedFromRateBasis: 'sales_line' } : rateBinding(part.taxRateId, 'sales_line')) })) }
      : {}),
    lineAmountsIncludeTax,
    // o3d-hqvrp.389, behind `xero_round_to_order_total_enabled` (off by default; with it off the payload is byte for byte what it was): the connector posts a Rounding line so the
    // document totals what the order totals. Not part of the posting key (lib/accounting/payload-key.ts).
    // An order accepted on the rounding allowance carries the figure whatever the setting says, and the connector refuses the document if it cannot meet it.
    ...(so.ledgerTotalPinned
      ? { orderTotal: documentTotal.toNumber(), orderTotalRequired: true as const }
      : roundToOrderTotal ? { orderTotal: documentTotal.toNumber() } : {}),
  }

  // AN UPDATE OF AN IMPORTED ORDER'S INVOICE KEEPS ITS EU VAT TREATMENT (lib/domain/sales/imported-order-invoice-treatment.ts). A refusal is thrown below, only where the update really is queued.
  // It acts on imported orders only; the stamped treatment further down acts on the others only, so no order gets both.
  const euUpdate = options?.updateInTx && so.accountingInvoiceId && settings.connector === 'xero'
    ? await treatImportedOrderUpdate(reader, { accountingInvoiceId: so.accountingInvoiceId, payload: payload as unknown as TreatablePayload, order: so, feeAccount: settings.euFeeAccount, roundingAccount: settings.roundingDifferenceAccount })
    : null
  // A document the EU treatment built has decided its own codes.
  const uncodedMaybeCards = euUpdate?.kind !== 'treated' ? giftCards.apply(payload, discountSplit, partTaxTypeOf) : []

  const sentCodes = [...new Set([...payload.lines.map((l) => l.taxType), payload.shippingTaxType, payload.discountTaxType, ...(payload.discountParts ?? []).map((part) => part.taxType)].filter((c): c is string => typeof c === 'string' && c.trim() !== '' && !isNoTaxType(c)))]
  const codeRates = sentCodes.length ? await reader.taxRate.findMany({ where: { accountingTaxType: { in: sentCodes }, active: true }, select: { accountingTaxType: true, rate: true } }) : []
  const rateOfSentCode = (code: string | null | undefined): number | null => {
    if (typeof code !== 'string' || code.trim() === '') return null
    if (isNoTaxType(code)) return 0
    const rates = new Set(codeRates.filter((r) => r.accountingTaxType === code).map((r) => Number(r.rate)))
    // A posted code a remap left on no active rate is priced at the rate the record bound it to.
    if (rates.size === 0) for (const pct of posted?.ratesByCode.get(code) ?? []) rates.add(Number(pct))
    return rates.size === 1 ? [...rates][0]! : null
  }
  // The invoice must book to the order's own total (lib/domain/sales/sales-invoice-reconciliation.ts): refused here rather than queued.
  // Only what the connector will actually send is reconciled (one shared decision, lib/domain/accounting/sales-document-tax-types.ts): a positive
  // shipping or discount amount whose account is not set is DROPPED by the builder, so it is refused here, naming the missing mapping.
  const droppedExtra = droppedExtraMapping(payload)
  if (droppedExtra === 'shipping') throw new SalesInvoiceExtraNotMappedError('shipping', Number(payload.shippingAmount), so.currency)
  if (droppedExtra === 'discount') throw new SalesInvoiceExtraNotMappedError('discount', Number(payload.discountAmount), so.currency)
  // A treated document has proved its own total.
  const reconciliation = euUpdate?.kind === 'treated' ? null : invoiceReconciliationProblem({
    lineAmountsIncludeTax,
    headerRate: vatPct,
    // The VAT of an exclusive document is what the ledger computes from the code each part is SENT on, so each code is priced here (a no-tax code is 0;
    // a code no active rate carries falls back to the line's stored VAT, and shipping / the discount to the header rate).
    lines: payload.lines.map((l, idx) => ({ quantity: l.quantity, unitAmount: l.unitAmount, discountAmount: l.discountAmount, rate: rateOfSentCode(l.taxType), storedTax: Number(so.lines[idx]?.taxForeign ?? 0) })),
    shippingRate: rateOfSentCode(payload.shippingTaxType),
    discountRate: rateOfSentCode(payload.discountTaxType),
    discountParts: connectorEmitsDiscount(payload) ? payload.discountParts?.map((part) => ({ amount: part.amount, rate: rateOfSentCode(part.taxType) })) : undefined,
    shippingAmount: connectorEmitsShipping(payload) ? payload.shippingAmount : undefined,
    discountAmount: connectorEmitsDiscount(payload) ? payload.discountAmount : undefined,
  }, documentTotal.toNumber())
  if (reconciliation) throw new SalesInvoiceDoesNotReconcileError(reconciliation, so.currency)
  // A gift card line that cannot be posted refuses the document wherever it would really be queued (a switched-off or shadowed posting blocks nothing).
  const giftCardProblem = giftCardLinesProblem(so.lines.map((l) => ({ giftCard: l.giftCard, name: l.description ?? l.sku ?? 'Item', tax: Number(l.taxForeign ?? 0) })), settings)
  const giftCardRefusal = giftCardProblem === null ? null : new SalesInvoiceGiftCardError(giftCardProblem, so.currency, so.lines.some((l) => l.giftCard === true && Number(l.taxForeign ?? 0) > 0.000001) ? 'taxed' : 'account')
  if (options?.checkOnly || (!options?.updateInTx && !options?.enqueueInTx)) {
    if (giftCardRefusal && settings.connector && await isAccountingSyncTypeEnabledFor(settings.connector, so.accountingInvoiceId ? 'SALES_INVOICE_UPDATE' : 'SALES_INVOICE')) throw giftCardRefusal
  }
  // A check stops here: it says whether the document reconciles, not whether the treatment of a made-here order below would refuse it (a moved country, a missing account).
  if (options?.checkOnly) return

  // THE EU VAT TREATMENT OF AN ORDER MADE HERE (lib/domain/sales/stamped-order-treatment.ts). A stamped order that did not come from WooCommerce (a webshop order) is invoiced the way the
  // import invoices a WooCommerce one: from here on `document` is what is queued, on every path, and where it cannot be built nothing is queued at all. An imported order's invoice is
  // treated by the importer, which hands its payload to the queue itself.
  let document = payload
  let retyped = false
  const facts = storedDestinationFacts(so)
  const stampedHere = facts ? { ...facts, lines: so.lines, orderTax: String(so.taxForeign) } : null
  // AN UPDATE TAKES THE SAME: a gift card goes on No VAT whatever code an earlier posting of the invoice carried it on. No webshop invoice has ever been
  // posted (the webshop has never been switched on), so there is no older code to keep.
  // A domestic sale with no landed-cost fee is queued as it was built, its gift cards on No VAT, and nothing more is read for it.
  if (stampedHere && stampedInvoiceIsBuiltAsItStands(stampedHere)) {
    document = withStampedGiftCards(payload as unknown as TreatablePayload, stampedHere) as unknown as typeof payload
  } else if (stampedHere) {
    const { basis } = stampedHere
    const postingType = so.euVatRegime ? basis?.scheme?.schemePostingTaxType : undefined
    const { storedSchemePostingTypeProblem } = await import('@/lib/connectors/xero/scheme-posting-check')
    const treatment = treatStampedOrderInvoice({
      ...stampedHere,
      payload: payload as unknown as TreatablePayload,
      connector: settings.connector,
      accounts: { ioss: settings.euVatIossAccount ?? null, ddp: settings.euVatDdpAccount ?? null, fee: settings.euFeeAccount ?? null, rounding: settings.roundingDifferenceAccount ?? null },
      orderTotal: documentTotal.toString(),
      headerRateId: orderDefaultRate?.id ?? null,
      orderRatePercent: so.taxRatePercent === null ? null : String(so.taxRatePercent),
      schemePostingTypeProblem: postingType ? await storedSchemePostingTypeProblem(postingType, new Date(), reader) : null,
      // Through the caller's transaction where there is one, from the settings already read.
      regimePolicy: await currentRegimePolicy(options?.client ? { client: options.client, settings } : { settings }),
    })
    const refusal = treatment.kind === 'refused' ? new SalesInvoiceTreatmentRefusedError(treatment.reason, treatment.missing, treatment.statesWayOut) : null
    if (refusal) {
      // Refused only where an invoice would be queued: with the type switched off nothing is queued and nothing is refused.
      if (settings.connector && await isAccountingSyncTypeEnabledFor(settings.connector, so.accountingInvoiceId ? 'SALES_INVOICE_UPDATE' : 'SALES_INVOICE')) throw refusal
      // No row is made, so the order itself says that nothing was queued and why: nothing builds the posting later.
      if (settings.connector) {
        await (reader as unknown as { activityLog: Pick<typeof db.activityLog, 'create'> }).activityLog.create({
          data: {
            entityType: 'SALES_ORDER',
            entityId: so.id,
            action: 'sales_invoice_not_queued',
            tag: 'sales',
            level: 'WARNING',
            description: `${so.accountingInvoiceId ? 'No update of the sales invoice was queued for this order: updates of sales invoices are switched off with the Sales Invoices setting' : 'No sales invoice was queued for this order: Sales Invoices is switched off'}, and the document could not have been built anyway. ${treatment.kind === 'refused' ? treatment.reason : ''}`.trim(),
            metadata: { orderId: so.id },
          },
        })
      }
      options?.onUpdateOutcome?.({ queued: false, reason: 'not-configured' })
      return
    }
    if (treatment.kind === 'treated') {
      document = treatment.payload as unknown as typeof payload
      retyped = (treatment.payload as unknown as Record<string, { route?: string }>)[EU_VAT_TREATMENT_PAYLOAD_KEY]?.route !== 'none'
    }
  }

  // An UPDATE of a posted invoice built on the rates' CURRENT codes because IMS has no usable record of the posted ones (none, an unconfirmed update behind none, an unreadable one, a posted code the tenant archived, a record that
  // names no line's rate) is flagged with an activity WARNING, written only when the update is really queued (an edit that is refused or shadowed writes nothing).
  // (A re-typed document carries the treatment's codes, not the rates' current ones: nothing to warn about.)
  const fallbackWarning = so.accountingInvoiceId && postedFallbackReason !== null && !retyped && euUpdate?.kind !== 'treated'
    ? async () => {
        const reasonText: Record<string, string> = {
          'no-record': 'no record of the posted invoice',
          'in-flight': 'an earlier update is still in flight and no confirmed record sits behind it',
          unusable: 'the newest invoice record is not usable',
          'archived-code': 'a posted tax code has since been archived in the accounting system',
          'retired-code': 'a posted tax code was retired by a tax re-key',
          'record-names-no-line-rates': 'the posted record names no VAT rate for its lines, so the update\'s lines were built on the current codes',
        }
        await (reader as unknown as { activityLog: Pick<typeof db.activityLog, 'create'> }).activityLog.create({
          data: {
            entityType: 'SALES_ORDER',
            entityId: so.id,
            action: 'sales_invoice_update_used_current_tax_codes',
            tag: 'sales',
            level: 'WARNING',
            description: `The update of invoice ${accountingInvoiceNumber} was built on the tax rates' CURRENT codes, not the codes the invoice was posted with, because ${reasonText[postedFallbackReason!] ?? postedFallbackReason}. If a tax rate was re-mapped since the invoice was posted, check the invoice's VAT in the accounting system after the update.`,
            metadata: { orderId: so.id, accountingInvoiceId: so.accountingInvoiceId, reason: postedFallbackReason, lines: so.lines.map((l, i) => ({ description: l.description, taxRateId: l.taxRateId, accountingTaxType: payload.lines[i]?.taxType ?? null })) },
          },
        })
      }
    : null

  if (options?.updateInTx) {
    // AN UPDATE OF A POSTED INVOICE whose shipping or discount carries no tax code would be refused when it is posted, after the edit had reported success (a manual order moved from an export destination to a
    // home one, say). Where the update really is queued, the edit is refused instead, with the reason; one that is not sent (switched off, shadowed) blocks nothing. Manual orders only.
    const uncoded = !isManualOrder(so) ? [] : findSalesDocumentTaxTypeProblems({ ...document, lines: [] }).filter((problem) => problem.kind !== 'inconsistent')
    // AN EDIT OF A CONFIRMED ORDER WITH A POSTED INVOICE: the update of that document is queued INSIDE the edit's transaction (the caller holds the order row lock and has already rewritten the lines, which `reader` -- the same
    // transaction -- read above), so the edit and the update that it owes commit together or not at all. The same helper as ever does the queueing, with the facade's transactional enqueue handed in as its queue: the chart and
    // document provenance guards, the producer-side hold (a shadow is recorded and nothing is sent) and the refusal inbox all apply as they did.
    if (!options.client) throw new Error('queueSalesInvoiceForOrder: updateInTx needs the transaction')
    if (!so.accountingInvoiceId) throw new Error('queueSalesInvoiceForOrder: updateInTx is for an order that already has an accounting invoice')
    const tx = options.client as unknown as Prisma.TransactionClient
    // #1132 MED-4: no update of an invoice whose delete is pending, read under the order lock the caller holds (the lock the delete request takes).
    await assertNoPendingDeletion(so.id, tx)
    const updatePayload = { ...(euUpdate?.kind === 'treated' ? euUpdate.payload : document), accountingInvoiceId: so.accountingInvoiceId }
    const idempotencyKey = accountingPayloadKey(`sales-invoice-update:${so.id}:${so.accountingInvoiceId}`, updatePayload)
    const { getActiveAccountingConnectorInfo } = await import('@/lib/accounting')
    await queueSalesInvoiceUpdateForExistingAccountingInvoice({
      salesOrderId: so.id,
      orderNumber,
      accountingInvoiceId: so.accountingInvoiceId,
      payload: updatePayload,
      idempotencyKey,
      chartConnector: settings.connector,
      documentConnector: asRoutableAccountingConnector(so.accountingInvoiceConnector),
    }, {
      getActiveAccountingConnectorInfo,
      queueAccountingSync: async (queueParams) => {
        // chartConnector RESTATED (not merely spread): the census of transactional enqueues reads own properties of the argument object.
        const outcome = await queueAccountingSyncTxWithOutcome(tx, { ...queueParams, chartConnector: queueParams.chartConnector })
        // Thrown inside the transaction: the row just written goes with the edit.
        if (outcome.queued && uncoded.length > 0) throw new SalesInvoiceExtraWithoutTaxCodeError(uncoded.map((problem) => problem.where), so.currency)
        if (outcome.queued && uncodedMaybeCards.length > 0) throw new SalesInvoiceUncertainGiftCardError(uncodedMaybeCards, so.currency)
        if (outcome.queued && giftCardRefusal) throw giftCardRefusal
        if (outcome.queued && euUpdate?.kind === 'refused') throw new SalesInvoiceEuTreatmentError(euUpdate.reason, so.currency)
        options.onUpdateOutcome?.(outcome)
        return outcome
      },
      logActivity,
      // The date-unknown warning of a shadowed update commits or rolls back with the edit.
      logShadowWarning: (params) => logActivityInTransaction(tx, { ...params, userId: null }),
      onEnqueued: async (outcome) => { if (outcome.queued && outcome.reason !== 'already-queued' && fallbackWarning) await fallbackWarning() },
      recordPostingRefusal: async ({ posting, ...record }) => { await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, posting, record) },
    })
    return
  }

  if (options?.enqueueInTx) {
    // The invoice is queued INSIDE the caller's transaction (live creation, draft finalisation): it commits with the order and the status, or none of them does.
    // The caller holds the order row lock (this enqueue asserts it) and a first invoice is the only thing queued this way.
    if (!options.client) throw new Error('queueSalesInvoiceForOrder: enqueueInTx needs the transaction')
    if (so.accountingInvoiceId) throw new Error('queueSalesInvoiceForOrder: an order that already has an accounting invoice is updated, not created, in a transaction')
    const outcome = await queueAccountingSyncTxWithOutcome(options.client as unknown as Prisma.TransactionClient, {
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: so.id,
      payload: document,
      idempotencyKey: accountingPayloadKey(options.rebuild ? `sales-invoice:${so.id}:${options.rebuild.keySuffix}` : `sales-invoice:${so.id}`, document),
      chartConnector: settings.connector,
    })
    // A refusal (the chart was retired, the connector moved, ...) rolls the whole transaction back; a shadow recorded by the producer-side hold, and a
    // type that is not configured to post, owe the ledger nothing and are not refusals.
    if (outcome.queued && giftCardRefusal) throw giftCardRefusal
    assertInvoiceQueuedOrNotOwed(outcome)
    return
  }

  if (so.accountingInvoiceId) {
    const updatePayload = {
      ...document,
      accountingInvoiceId: so.accountingInvoiceId,
    }
    const idempotencyKey = accountingPayloadKey(`sales-invoice-update:${so.id}:${so.accountingInvoiceId}`, updatePayload)
    // o3d-j625 r4 (Codex HIGH 4): the facade, not `queueXeroSync` — see sales-invoice-update-sync.ts.
    const { getActiveAccountingConnectorInfo, queueAccountingSync: queueUpdate } = await import('@/lib/accounting')
    await queueSalesInvoiceUpdateForExistingAccountingInvoice({
      salesOrderId: so.id,
      orderNumber,
      accountingInvoiceId: so.accountingInvoiceId,
      payload: updatePayload,
      idempotencyKey,
      // o3d-j625: the chart these account codes came from, so this helper's own resolution of the
      // active connector cannot silently disagree with the one that produced them.
      chartConnector: settings.connector,
      // o3d-j625 r3 (Codex HIGH 2): and whose invoice `so.accountingInvoiceId` — the document this update
      // is posted AGAINST — actually is. The chart cannot answer that: the id survives a switch.
      documentConnector: asRoutableAccountingConnector(so.accountingInvoiceConnector),
    }, {
      getActiveAccountingConnectorInfo,
      queueAccountingSync: queueUpdate,
      logActivity,
      onEnqueued: async (outcome) => { if (outcome.queued && outcome.reason !== 'already-queued' && fallbackWarning) await fallbackWarning() },
      // o3d-j625 r4: the refusal lands in the exception inbox, where an operator will find it.
      // r10: the outcome is deliberately dropped here — this site reports the refusal and has nothing
      // to retry with, unlike the reconciler, which is the caller the return value exists for.
      recordPostingRefusal: async ({ posting, ...record }) => { await recordAccountingPostingRefusal(db as unknown as PostingRefusalClient, posting, record) },
    })
    return
  }

  // o3d-j625: `chartConnector` closes the window between the `getAccountingSettings()` above — which
  // resolved the active connector and returned THAT connector's chart — and this enqueue, which used to
  // resolve it again. Everything in `payload` between the two (`salesAccount` on every line,
  // `shippingAccountCode`, `discountAccountCode`) is the first read's; the row used to be the last
  // read's. It is not a lock: the row is now ROUTED by the same resolution the codes came from, so no
  // window remains for them to disagree across. A chart whose connector has since been retired is
  // refused and recorded by the facade (accounting_enqueue_refused_retired_chart) rather than posted to
  // the wrong books; the invoice is re-queued by finalising the order again.
  const invoiceEnqueued = await queueAccountingSync({
    type: 'SALES_INVOICE',
    referenceType: 'SalesOrder',
    referenceId: so.id,
    payload: document,
    idempotencyKey: accountingPayloadKey(`sales-invoice:${so.id}`, document),
    chartConnector: settings.connector,
  })
  // o3d-j625 r3 (Codex HIGH 1 family) — AND THE ANSWER IS READ.
  //
  // This function returns `void`, and both callers go straight on to report the order created or
  // finalised. A refusal — the chart was retired between the settings read above and this line — left
  // the order finalised with no invoice queued, no warning, and nothing that retries: the enqueue
  // RETURNS a refusal rather than throwing, so the callers' `catch` never saw it.
  //
  // Reported rather than thrown: finalising the order is a local decision the operator made and is not
  // wrong; what is wrong is nobody being told the invoice did not go.
  if (postingIsOwed(invoiceEnqueued)) {
    await reportPostingNotQueued({
      entityType: 'SALES_ORDER',
      entityId: so.id,
      action: 'sales_invoice_not_queued',
      // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
      kind: 'sales_invoice_order',
      posting: `the sales invoice for ${orderNumber}`,
      committed: 'the order is invoiced in IMS',
      remedy:
        // o3d-j625 r6 (review H4): a finalised order cannot be finalised again, so nothing raises this invoice again.
        'Raise the invoice by hand in the books it belongs to.',
      outcome: invoiceEnqueued,
      metadata: { orderNumber, chartConnector: settings.connector },
    })
  }
}
