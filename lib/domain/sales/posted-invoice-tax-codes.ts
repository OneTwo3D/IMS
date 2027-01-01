/**
 * THE TAX CODES A SALES INVOICE WAS POSTED WITH, read back from the invoice's own sync record.
 *
 * Owner ruling: once an invoice is posted, its refunds and credit notes reverse its goods lines, its discount and its shipping on the codes the INVOICE POSTED WITH. A tax rate remapped to another
 * accounting code afterwards (an in-place edit of the rate: no row keeps the old code) only affects invoices not yet posted; a credit note that read the rate's current code instead would move VAT
 * between codes (and VAT boxes) in the ledger.
 *
 * The record is the payload of the order's newest usable sync row of type SALES_INVOICE / SALES_INVOICE_UPDATE that names the document (what was sent; see readPostedInvoiceTaxCodes). Each goods line, each part of a per-rate discount, the
 * header discount and the shipping carry the id of the tax rate their code was read from (`taxRateId`, `discountTaxRateId`, `shippingTaxRateId`: bindings the ledger never sees), so a code is looked up by rate id,
 * never by position. A code is returned only when the record states it unambiguously AND binds it to a rate (a payload the EU treatment retyped has lost its bindings): anything else answers null and the
 * caller keeps its existing derivation (the rate's current code), which is also what an order with no posted invoice does.
 *
 * PRICING. The old code may now be on no TaxRate row at all (the remap edits the rate in place), so the rate a posted code carried is the PERCENTAGE of the rate the record binds it to (a remap does not
 * change it): `ratesByCode` holds those pairs (a reverse-charged rate is left out: its code is the swap code, priced from its own mapping) and `withPostedCodeRates` unions them into a rate index, so a code
 * mapped on both sides to different rates still reads as ambiguous.
 */
import { PARALLEL_DRAFT_PAYLOAD_KEY, isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import type { db } from '@/lib/db'
import type { Prisma } from '@/app/generated/prisma/client'
import { ACCOUNTING_PAYLOAD_CONNECTION_KEY } from '@/lib/connectors/accounting-connection-provenance'
import { ledgerStanding, NAMES_A_DOCUMENT_WHERE, PROVEN_LEDGER_FACT_WHERE } from '@/lib/domain/accounting/ledger-standing'
import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'
import { COUPON_DISCOUNT_PAYLOAD_KEY, payloadHasCouponDiscountShape } from '@/lib/domain/accounting/coupon-discount-shape'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { toDecimal } from '@/lib/domain/math/decimal'
import type { DiscountTaxSplitEntry } from '@/lib/domain/sales/discount-tax-split'
import { readImportedInvoiceEvidence } from '@/lib/domain/sales/imported-order-invoice-evidence'
import { invoicedGiftCardVerdict } from '@/lib/domain/sales/invoiced-gift-card-lines'
import { buildTaxTypeRateIndex, type TaxTypeRateIndex } from '@/lib/domain/sales/refund-posted-tax-identity'

/**
 * THE ROWS THIS RECORD IS READ FROM, WHICH SYNC-LOG RETENTION MUST NEVER DELETE (owner ruling 2026-11-28: keep the posted tax codes, not the whole payload).
 *
 * The connector-confirmed SALES_INVOICE / SALES_INVOICE_UPDATE rows of an order that name the ledger document (the rows `readPostedInvoiceTaxCodes` reads the payload of). Retention never deletes them (data-retention.ts),
 * and at the normal window it compacts their payload to `postedInvoicePayloadProjection`: the posted codes and the non-personal fields stay, customer names, emails, line text and the reference go. Every other row keeps today's retention.
 *
 * Why no "newest row per document" exemption: the walk in `readPostedInvoiceTaxCodes` stops at the newest row that is not provably unsent. A newer row that is unproven (a claimed failure, PENDING or PROCESSING work,
 * an operator assertion, a cancellation not proven absent) is already kept by retention's own exemptions (POSTABLE statuses, the unresolved abandoned claim, asserted evidence), and when retention compacts it, it keeps the
 * `accountingInvoiceId` it names (`invoiceRowTombstonePayload`), so it stays a candidate of the walk and the reader answers "no record" rather than reading an older version. A newer row that provably sent nothing (a shadow,
 * a proven-absent cancellation) is skipped by the walk, so deleting it changes nothing.
 */
export const POSTED_INVOICE_RECORD_WHERE: Prisma.AccountingSyncLogWhereInput = {
  AND: [
    PROVEN_LEDGER_FACT_WHERE,
    NAMES_A_DOCUMENT_WHERE,
    { connector: 'xero', type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] }, referenceType: 'SalesOrder' },
  ],
}

const PROJECTED_LINE_KEYS = ['taxRateId', 'taxRateBasis', 'postedFromRateId', 'postedFromRateBasis', 'taxType', 'quantity', 'unitAmount', 'discountAmount', 'accountCode', 'itemCode', 'noTaxKind', 'lineAmount', 'taxAmount'] as const
const PROJECTED_PART_KEYS = ['taxRateId', 'taxRateBasis', 'postedFromRateId', 'postedFromRateBasis', 'taxType', 'amount', 'noTaxKind'] as const
const PROJECTED_SCALAR_KEYS = [
  'accountingInvoiceId', 'invoiceNumber', 'date', 'dateUnknown', 'dueDate', 'currency', 'currencyRateToBase', 'lineAmountsIncludeTax', 'orderTotal',
  'shippingAmount', 'shippingAccountCode', 'shippingTaxType', 'shippingTaxRateId', 'shippingTaxRateBasis', 'shippingPostedFromRateId', 'shippingPostedFromRateBasis',
  'discountAmount', 'discountAccountCode', 'discountTaxType', 'discountTaxRateId', 'discountTaxRateBasis', 'discountPostedFromRateId', 'discountPostedFromRateBasis',
  // The row's origin stamp (a compacted row's origin check reads it from the payload beside the column), the EU treatment record and the posting mode: none of them personal.
  ACCOUNTING_PAYLOAD_CONNECTION_KEY, '_euVatTreatment', '_postingMode', COUPON_DISCOUNT_PAYLOAD_KEY,
  // The parallel-phase draft stamp (prefix and source number: nothing personal): a compacted draft must still read as a draft.
  PARALLEL_DRAFT_PAYLOAD_KEY,
] as const

function pick(source: unknown, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof source !== 'object' || source === null) return out
  const record = source as Record<string, unknown>
  for (const key of keys) if (record[key] !== undefined && record[key] !== null) out[key] = record[key]
  return out
}

/**
 * WHAT RETENTION LEAVES OF A POSTED INVOICE RECORD (owner ruling: keep the tax codes, not the whole payload). After the retention window the payload of a POSTED_INVOICE_RECORD_WHERE row is reduced to this
 * projection: the posted tax codes and the rate each was read from (lines, per-rate discount parts, header discount, shipping), the document's id, number, date, currency and amounts, and the quantities and
 * account codes of its lines (what the posted-date and invoicing-state readers use). Customer name and email, line descriptions and the reference are removed. `postedTaxCodesFromPayload` reads a projection exactly
 * as it reads the original, and `_compactedProjection` marks it. Pure.
 */
export function postedInvoicePayloadProjection(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) return {}
  const record = payload as Record<string, unknown>
  const out: Record<string, unknown> = pick(record, PROJECTED_SCALAR_KEYS)
  if (Array.isArray(record.lines)) out.lines = record.lines.map((line) => pick(line, PROJECTED_LINE_KEYS))
  if (Array.isArray(record.discountParts)) out.discountParts = record.discountParts.map((part) => pick(part, PROJECTED_PART_KEYS))
  out._compactedProjection = true
  return out
}

/**
 * What retention leaves of a xero SALES_INVOICE / SALES_INVOICE_UPDATE row of an order that it compacts and that is not a posted record: the document id it names (so a compacted newer update stays a candidate of
 * the reader's walk) and the row's origin stamp (so its origin check still reads it), nothing else. Null for any other connector, reference type or type: those compact to exactly `{}` as before.
 */
export function invoiceRowTombstonePayload(row: { connector?: string | null; referenceType?: string | null; type: string; payload: unknown }): Record<string, unknown> | null {
  if (row.connector !== 'xero' || row.referenceType !== 'SalesOrder') return null
  if (row.type !== 'SALES_INVOICE' && row.type !== 'SALES_INVOICE_UPDATE') return null
  const record = typeof row.payload === 'object' && row.payload !== null ? (row.payload as Record<string, unknown>) : {}
  const id = record.accountingInvoiceId
  // THE COUPON-DISCOUNT SHAPE OF A ROW THAT STILL STANDS (an operator-asserted create, an unconfirmed one): the stamp and the discount account survive compaction wherever the row is not a confirmed posted record
  // (that projection keeps them already), or the order would read as netted and a refund would be raised against its invoice in the wrong shape. Rows that never carried the stamp compact exactly as before.
  const shape = payloadHasCouponDiscountShape(record)
    ? { [COUPON_DISCOUNT_PAYLOAD_KEY]: true, ...pick(record, ['discountAccountCode']) }
    : {}
  const hasId = typeof id === 'string' && id.trim() !== ''
  if (!hasId && Object.keys(shape).length === 0 && !isParallelDraftSyncRow({ payload: record })) return null
  return { ...(hasId ? { accountingInvoiceId: id } : {}), ...pick(record, [ACCOUNTING_PAYLOAD_CONNECTION_KEY, PARALLEL_DRAFT_PAYLOAD_KEY]), ...shape }
}

export type PostedInvoiceTaxCodes = {
  /** rate id -> the (post reverse-charge-swap) code its goods lines were posted on. */
  lineCodeByRateId: ReadonlyMap<string, string>
  /** rate id -> the code its discount part was posted on (only when the invoice carried per-rate discount parts). */
  discountCodeByRateId: ReadonlyMap<string, string>
  /** The code the invoice's discount parts without a rate of their own were posted on (the order default's), or null. */
  orderDefaultDiscountCode: string | null
  /** True when the invoice carried per-rate discount parts (an apportioned order's discount). */
  hasDiscountParts: boolean
  /** The code the single (header-rate) discount line was posted on, when it names the rate it was read from; else null. */
  headerDiscountCode: string | null
  /** The code the shipping line was posted on, when it names the rate it was read from; else null. */
  shippingCode: string | null
  /** The rate the record says the shipping code was read from (the default rate at the time), or null. An update keeps the posted code only while that is still the order's default rate. */
  shippingRateId: string | null
  /** The rate the record says the discount's header code was read from (the default rate at the time), or null: the header line's, and the no-rate part's. */
  discountRateId: string | null
  /**
   * code -> the rates the record bound it to, each with the BASIS it was bound on: `sales_line` for a goods line or a discount part (a reverse-charged rate's code there is the swap code), `plain` for the
   * header discount and shipping (posted on the rate's own code, reverse-charged or not).
   */
  rateIdsByCode: ReadonlyMap<string, ReadonlyArray<{ rateId: string; basis: 'sales_line' | 'plain' }>>
  /** code -> the normalised percentages of those rates, filled by the reader (empty from the pure parse). */
  ratesByCode: ReadonlyMap<string, ReadonlySet<string>>
  /** The fee lines the invoice posted as No VAT (`fee-no-tax` on NONE): the account each went to and its amount at two places (`postedNoVatFeeAccounts`). */
  noVatFeeLines: ReadonlyArray<{ accountCode: string; amount: string }>
  /** True when the posted invoice carried at least one gift card line as No VAT (`gift-card-no-tax` on NONE). */
  giftCardsOnNoVat: boolean
  /** The accounts those gift card lines were posted to: a refunded card goes back to the account the invoice used, whatever the setting says now. */
  giftCardAccounts?: ReadonlyArray<string>
  /** The invoice's lines as recorded: a refunded card the invoice did not mark as one is credited on the account its line has here. */
  recordedLines?: ReadonlyArray<unknown>
  /** The order lines that invoice carried that way (`withGiftCardLines`, filled by the reader only), or a webshop order's stamped gift card lines (`withStampedGiftCardLines`): credited as No VAT. */
  giftCardLineIds?: ReadonlySet<string>
  /** True when the posted invoice carried its coupon discount on the discount account (lib/domain/accounting/coupon-discount-shape.ts). A credit note against it is refused until credit notes know that shape. */
  couponDiscountToAccount?: boolean
  /** Rates the record gives two different codes (in its goods lines or its discount parts): never guessed, and a refund of such a rate is refused (`postedCodesAmbiguityRefusal`). */
  ambiguousRateIds: ReadonlySet<string>
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null)

/**
 * The rate a payload field's code was read from: its binding key, else the `posted…` key an UPDATE writes when it re-sends a POSTED code that is no longer the rate's current code (it must not bind that code to the rate:
 * the retired-code guard would read the binding as "the code this rate carries now" and refuse a rate a re-key cleared). The posted key (`posted…FromRateId`) is one the guard never reads: its binding scan matches `taxRateId` and `<word>TaxRateId` only.
 */
function boundRateId(record: Record<string, unknown>, bindingKey: string, postedKey: string): string | null {
  return text(record[bindingKey]) ?? text(record[postedKey])
}

/** rate id -> code over a list of payload objects; a rate the record gives two different codes is left out of the map (ambiguous, never guessed) and named in `ambiguousInto`, where the refund refuses it. */
function codesByRate(items: unknown, ambiguousInto?: Set<string>): Map<string, string> {
  const out = new Map<string, string>()
  const ambiguous = new Set<string>()
  if (!Array.isArray(items)) return out
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const rateId = boundRateId(record, 'taxRateId', 'postedFromRateId')
    const code = text(record.taxType)
    if (!rateId || !code) continue
    const known = out.get(rateId)
    if (known !== undefined && known !== code) ambiguous.add(rateId)
    out.set(rateId, code)
  }
  for (const id of ambiguous) { out.delete(id); ambiguousInto?.add(id) }
  return out
}

/** The code of a line posted with no VAT. */
const NO_VAT = 'NONE'

/** The `fee-no-tax` lines of a sent payload that name their account. */
function noVatFeeLinesOf(lines: readonly unknown[]): Array<{ accountCode: string; amount: string }> {
  return lines.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const line = item as Record<string, unknown>
    const accountCode = text(line.accountCode)
    const quantity = Number(line.quantity)
    const unit = Number(line.unitAmount)
    if (line.noTaxKind !== 'fee-no-tax' || line.taxType !== NO_VAT || !accountCode || !Number.isFinite(quantity) || !Number.isFinite(unit)) return []
    return [{ accountCode, amount: toDecimal(quantity).times(unit).minus(Number(line.discountAmount ?? 0)).toFixed(2) }]
  })
}

/** The accounts of a sent payload's gift card lines (`gift-card-no-tax` on NONE). */
export function giftCardAccountsOf(lines: unknown): string[] {
  if (!Array.isArray(lines)) return []
  return [...new Set(lines.flatMap((item) => {
    const line = item as { noTaxKind?: unknown; taxType?: unknown; accountCode?: unknown } | null
    const accountCode = line?.noTaxKind === 'gift-card-no-tax' && line.taxType === NO_VAT ? text(line.accountCode) : null
    return accountCode ? [accountCode] : []
  }))]
}

/** What the matching of fee lines reads of an order line. */
export type PostedFeeOrderLine = { id: string; productId: string | null; taxRateId?: string | null; taxForeign: unknown; totalForeign: unknown }

/**
 * WHICH ORDER LINES DID THE INVOICE POST AS A FEE WITH NO VAT, AND TO WHICH ACCOUNT? Line id -> account. A posted line names no order line, so an order line that
 * stores no product, no rate and no VAT is matched by its amount, and is answered only where the posted fee lines of that amount are enough for every such order line
 * of it and name one account. Anything else is left out, and a refund of it is judged as a line with no VAT rate of its own.
 */
export function postedNoVatFeeAccounts(lines: ReadonlyArray<PostedFeeOrderLine>, posted: PostedInvoiceTaxCodes | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!posted || posted.noVatFeeLines.length === 0) return out
  const byAmount = new Map<string, string[]>()
  for (const line of lines) {
    if (posted.giftCardLineIds?.has(line.id)) continue
    if (line.productId || line.taxRateId || Number(line.taxForeign) !== 0 || !(Number(line.totalForeign) > 0)) continue
    const amount = toDecimal(String(line.totalForeign)).toFixed(2)
    byAmount.set(amount, [...(byAmount.get(amount) ?? []), line.id])
  }
  for (const [amount, ids] of byAmount) {
    const matches = posted.noVatFeeLines.filter((fee) => fee.amount === amount)
    const accounts = new Set(matches.map((fee) => fee.accountCode))
    if (matches.length < ids.length || accounts.size !== 1) continue
    for (const id of ids) out.set(id, [...accounts][0]!)
  }
  return out
}

/** The posted codes a sent invoice payload states, or null when it is not an invoice payload with lines. */
export function postedTaxCodesFromPayload(payload: unknown): PostedInvoiceTaxCodes | null {
  if (typeof payload !== 'object' || payload === null) return null
  const record = payload as Record<string, unknown>
  if (!Array.isArray(record.lines)) return null
  const parts = Array.isArray(record.discountParts) ? record.discountParts : []
  const noRateCodes = new Set<string>()
  // A part marked as the gift cards' share IS the no-rate group's. The goods' part may carry no rate id either (merged under the card group when the card comes first); its code is then read from the goods lines' rate.
  let cardSharePosted = false
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) continue
    const p = part as Record<string, unknown>
    const code = text(p.taxType)
    if (code === 'NONE' && p.noTaxKind === 'gift-card-no-tax') cardSharePosted = true
    if (code && !boundRateId(p, 'taxRateId', 'postedFromRateId')) noRateCodes.add(code)
  }
  const ambiguousRateIds = new Set<string>()
  const lineCodeByRateId = codesByRate(record.lines, ambiguousRateIds)
  const discountCodeByRateId = codesByRate(parts, ambiguousRateIds)
  const discountRateId = boundRateId(record, 'discountTaxRateId', 'discountPostedFromRateId')
  const shippingRateId = boundRateId(record, 'shippingTaxRateId', 'shippingPostedFromRateId')
  const headerDiscountCode = discountRateId ? text(record.discountTaxType) : null
  const shippingCode = shippingRateId ? text(record.shippingTaxType) : null
  const rateIdsByCode = new Map<string, Array<{ rateId: string; basis: 'sales_line' | 'plain' }>>()
  const bind = (code: string | null, rateId: string | null, basis: 'sales_line' | 'plain') => {
    if (!code || !rateId) return
    const list = rateIdsByCode.get(code) ?? []
    if (!list.some((b) => b.rateId === rateId && b.basis === basis)) list.push({ rateId, basis })
    rateIdsByCode.set(code, list)
  }
  for (const [rateId, code] of lineCodeByRateId) bind(code, rateId, 'sales_line')
  for (const [rateId, code] of discountCodeByRateId) bind(code, rateId, 'sales_line')
  bind(headerDiscountCode, discountRateId, 'plain')
  bind(shippingCode, shippingRateId, 'plain')
  return {
    lineCodeByRateId,
    discountCodeByRateId,
    orderDefaultDiscountCode: cardSharePosted ? 'NONE' : parts.length > 0 ? (noRateCodes.size === 1 ? [...noRateCodes][0]! : text(record.discountTaxType)) : null,
    hasDiscountParts: parts.length > 0,
    headerDiscountCode,
    shippingCode,
    shippingRateId,
    discountRateId,
    rateIdsByCode,
    ratesByCode: new Map(),
    ambiguousRateIds,
    noVatFeeLines: noVatFeeLinesOf(record.lines),
    giftCardAccounts: giftCardAccountsOf(record.lines),
    recordedLines: record.lines,
    giftCardsOnNoVat: record.lines.some((line) => {
      const l = line as { noTaxKind?: unknown; taxType?: unknown } | null
      return l?.noTaxKind === 'gift-card-no-tax' && l.taxType === NO_VAT
    }),
    ...(payloadHasCouponDiscountShape(record) ? { couponDiscountToAccount: true } : {}),
  }
}

type RecordClient = Pick<typeof db, 'accountingSyncLog' | 'taxRate' | 'salesOrder'>

/**
 * WHICH ORDER LINES DID THE INVOICE POST AS A GIFT CARD WITH NO VAT? The one matcher (invoiced-gift-card-lines.ts), against the invoice the credit note treatment reads (the create that posted the document), so the two can
 * never disagree; and against the version whose codes were just read, so a card a later update moved onto a tax code is not answered. Only a certain match counts: anything else is judged as before, never guessed.
 */
async function withGiftCardLines(client: RecordClient, orderId: string, accountingInvoiceId: string, posted: unknown, codes: PostedInvoiceTaxCodes): Promise<PostedInvoiceTaxCodes> {
  if (!codes.giftCardsOnNoVat) return codes
  const { original } = await readImportedInvoiceEvidence(client, orderId, accountingInvoiceId)
  const order = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: { lines: { select: { id: true, productId: true, sku: true, description: true, qty: true, unitPriceForeign: true, taxRateId: true, taxForeign: true, wclcFeeKind: true } } },
  })
  const ids = new Set((order?.lines ?? []).filter((line) => invoicedGiftCardVerdict(original, line) === 'gift-card' && invoicedGiftCardVerdict(posted as Record<string, unknown>, line) === 'gift-card').map((line) => line.id))
  if (ids.size === 0) return codes
  // A card posted on NONE was posted at no VAT, whatever the tax table holds.
  return { ...codes, giftCardLineIds: ids, ratesByCode: new Map([...codes.ratesByCode, [NO_VAT, new Set(['0'])]]) }
}

/**
 * The tax codes the order's posted invoice carries, or null when the order has no posted invoice (`accountingInvoiceId` null) or no usable record of it (a Xeroom-posted or hand-linked invoice has no row
 * here, and the record lasts only while the sync log is retained): the caller then reads the rates' current codes, as before.
 *
 * WHICH ROW. Walking the xero SALES_INVOICE / SALES_INVOICE_UPDATE rows that name the document (by `externalTransactionId`, or for an unconfirmed update by the `accountingInvoiceId` in its payload),
 * NEWEST first (createdAt, then id): a row that PROVABLY sent nothing is skipped (a shadow IMS recorded instead of queuing, a CANCELLED row proven not to have reached the ledger, a FAILED row with no
 * document id that was never claimed, so no request was made) and the next row is considered; the first other row decides. It speaks only if the connector confirmed it (ledgerStanding CONFIRMED_POSTED:
 * never an operator assertion) and its payload is readable. Anything else as the newest candidate (an accepted update still PENDING or PROCESSING, an asserted row, a CANCELLED row not proven absent, a
 * compacted payload) answers null: the record is not trusted to say what the document carries, and an OLDER version is never read in its place.
 *
 * PRICING PAIRS. A posted code's rate is the percentage of the rate the record binds it to, except: a `sales_line` binding of a reverse-charged rate (its code is the swap code, priced from its own mapping),
 * a code equal to `reverseChargeSalesTaxType`, and a rate that currently has no accounting code (its fallback code is the order default's, which that rate's percentage must not price).
 */
export type PostedRecordAbsence = 'no-record' | 'in-flight' | 'unusable'

export type PostedRecordReadOptions = {
  reverseChargeSalesTaxType?: string | null
  /**
   * For the UPDATE builder only: when the newest row is IMS's own SALES_INVOICE_UPDATE still PENDING or PROCESSING, read ITS payload instead of answering "in flight". The pending update is read because it reaches
   * the ledger FIRST (it will replace the confirmed document's lines), so a further edit must build on the codes it carries, not because its codes were proven: a confirmed connector row must still sit behind it in the walk
   * (else the answer is "no record"), and if the pending update is later refused or cancelled the next edit rebuilds from the then-newest row. A refund never sets it: it reverses what the ledger holds.
   */
  allowPendingUpdate?: boolean
}

export async function readPostedInvoiceTaxCodes(
  client: RecordClient,
  orderId: string,
  accountingInvoiceId: string | null | undefined,
  options: PostedRecordReadOptions = {},
): Promise<PostedInvoiceTaxCodes | null> {
  return withStampedGiftCardLines(client, orderId, (await readPostedInvoiceRecord(client, orderId, accountingInvoiceId, options)).codes)
}

/**
 * A WEBSHOP ORDER'S GIFT CARDS ARE CREDITED AS NO VAT, whatever rate their lines name (lib/domain/accounting/gift-card-lines.ts). A posted invoice that carried them so says
 * the same; one that did not is followed as posted. With no usable record of an invoice (not posted yet, say) the order's own stamp answers, and the record returned holds that alone.
 * `codes` is what the invoice's record says, or null.
 */
export async function withStampedGiftCardLines(
  client: Pick<typeof db, 'salesOrder'>,
  orderId: string,
  codes: PostedInvoiceTaxCodes | null,
): Promise<PostedInvoiceTaxCodes | null> {
  if (codes && !codes.giftCardsOnNoVat) return codes
  const order = await client.salesOrder.findUnique({ where: { id: orderId }, select: { euVatRegimeBasis: true, lines: { select: { id: true, productId: true, taxForeign: true, giftCard: true } } } })
  const ids = new Set((order?.lines ?? []).filter((line) => isStampedGiftCardLine(order!.euVatRegimeBasis, line)).map((line) => line.id))
  if (ids.size === 0) return codes
  const base = codes ?? postedTaxCodesFromPayload({ lines: [] })!
  return { ...base, giftCardLineIds: ids, ratesByCode: new Map([...base.ratesByCode, [NO_VAT, new Set(['0'])]]) }
}

/**
 * `readPostedInvoiceRecord`: `readPostedInvoiceTaxCodes` above with the REASON when there is no record: `no-record` (no sync row speaks for the document: Xeroom-posted, hand-linked or none left), `in-flight` (the newest row is an update still
 * PENDING or PROCESSING) or `unusable` (the newest row is not a connector-confirmed fact, or its payload is unreadable).
 */
export async function readPostedInvoiceRecord(
  client: RecordClient,
  orderId: string,
  accountingInvoiceId: string | null | undefined,
  options: PostedRecordReadOptions = {},
): Promise<{ codes: PostedInvoiceTaxCodes | null; reason: PostedRecordAbsence | null }> {
  const none = (reason: PostedRecordAbsence) => ({ codes: null, reason })
  if (!accountingInvoiceId) return none('no-record')
  const candidates = await client.accountingSyncLog.findMany({
    where: {
      connector: 'xero',
      type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] },
      referenceType: 'SalesOrder',
      referenceId: orderId,
      OR: [{ externalTransactionId: accountingInvoiceId }, { payload: { path: ['accountingInvoiceId'], equals: accountingInvoiceId } }],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, type: true, status: true, externalTransactionId: true, abandonedBeforeRemoteCall: true, settlementBasis: true, attemptRevision: true, processingStartedAt: true },
    take: 25,
  })
  let chosen: string | null = null
  let pendingUpdate: string | null = null
  for (const row of candidates) {
    // A failure that was never claimed made no request (no claim, no document id): the only "no remote attempt" evidence the row carries.
    const neverSent = row.status === 'FAILED' && row.attemptRevision === 0 && row.processingStartedAt === null
    const standing = ledgerStanding(row, { couldHaveReachedLedger: neverSent ? false : undefined })
    if (standing === 'PROVEN_NOT_POSTED' || standing === 'SHADOW_NOT_SENT_BY_IMS') continue
    if (standing === 'LIVE_WORK' && options.allowPendingUpdate && pendingUpdate === null && row.type === 'SALES_INVOICE_UPDATE') { pendingUpdate = row.id; continue }
    if (standing !== 'CONFIRMED_POSTED') return none(standing === 'LIVE_WORK' ? 'in-flight' : 'unusable')
    chosen = row.id
    break
  }
  // No confirmed row anywhere in the walk (a Xeroom-posted or hand-linked invoice, or nothing left): there is no record, whatever sits unconfirmed in front of it.
  if (chosen === null) return none('no-record')
  const body = await client.accountingSyncLog.findUnique({ where: { id: chosen }, select: { payload: true } })
  const pendingBody = pendingUpdate ? await client.accountingSyncLog.findUnique({ where: { id: pendingUpdate }, select: { payload: true } }) : null
  const pendingCodes = pendingBody ? postedTaxCodesFromPayload(pendingBody.payload) : null
  const codes = pendingCodes ?? (body ? postedTaxCodesFromPayload(body.payload) : null)
  if (!codes) return none('unusable')
  const readPayload = pendingCodes ? pendingBody?.payload : body?.payload
  const answer = async (withRates: PostedInvoiceTaxCodes) => ({ codes: await withGiftCardLines(client, orderId, accountingInvoiceId, readPayload, withRates), reason: null })
  const rateIds = [...new Set([...codes.rateIdsByCode.values()].flatMap((bound) => bound.map((b) => b.rateId)))]
  // A fee posted on NONE was posted at no VAT, whatever the tax table holds.
  const noVat: Array<[string, Set<string>]> = codes.noVatFeeLines.length > 0 ? [[NO_VAT, new Set(['0'])]] : []
  if (rateIds.length === 0) return answer({ ...codes, ratesByCode: new Map(noVat) })
  const rates = await client.taxRate.findMany({ where: { id: { in: rateIds } }, select: { id: true, rate: true, reverseCharge: true, accountingTaxType: true } })
  const byId = new Map(rates.map((r) => [r.id, r] as const))
  const ratesByCode = new Map<string, Set<string>>(noVat)
  for (const [code, bound] of codes.rateIdsByCode) {
    if (options.reverseChargeSalesTaxType && code === options.reverseChargeSalesTaxType) continue
    const pcts = new Set<string>()
    for (const { rateId, basis } of bound) {
      const r = byId.get(rateId)
      if (!r) continue
      if (basis === 'sales_line' && r.reverseCharge) continue
      if (!r.accountingTaxType || r.accountingTaxType.trim() === '') continue
      pcts.add(toDecimal(r.rate).toString())
    }
    if (pcts.size > 0) ratesByCode.set(code, pcts)
  }
  return answer({ ...codes, ratesByCode })
}

/** The rate index with the posted codes' rates unioned in (a code the table no longer maps is priced at the rate it was posted at; one mapped to a different rate stays ambiguous). */
export function withPostedCodeRates(index: TaxTypeRateIndex, posted: PostedInvoiceTaxCodes | null): TaxTypeRateIndex {
  if (!posted || posted.ratesByCode.size === 0) return index
  const out: TaxTypeRateIndex = new Map([...index].map(([code, rates]) => [code, new Set(rates)] as const))
  for (const [code, pcts] of posted.ratesByCode) {
    const set = out.get(code) ?? new Set<string>()
    for (const pct of pcts) set.add(pct)
    out.set(code, set)
  }
  return out
}

/** `buildTaxTypeRateIndex` over the current sales rates, with the posted codes' rates unioned in. */
export function postedAwareRateIndex(taxRates: readonly { accountingTaxType?: string | null; rate?: Parameters<typeof buildTaxTypeRateIndex>[0][number]['rate'] }[], posted: PostedInvoiceTaxCodes | null): TaxTypeRateIndex {
  return withPostedCodeRates(buildTaxTypeRateIndex(taxRates), posted)
}

/** The code a goods line at this rate was posted on, or null when the order has no posted record of it. */
export function postedLineTaxType(posted: PostedInvoiceTaxCodes | null, taxRateId: string | null | undefined): string | null {
  if (!posted || !taxRateId) return null
  return posted.lineCodeByRateId.get(taxRateId) ?? null
}

/**
 * The code this split group's discount part was posted on, or null when the invoice carried no per-rate parts or does not state it. A group with a rate: its part's code, else its goods lines' code
 * (one derivation for both). A group with no rate: the parts' order-default code.
 */
export function postedDiscountTaxType(posted: PostedInvoiceTaxCodes | null, entry: Pick<DiscountTaxSplitEntry, 'taxRateId'>, currentDefaultRateId?: string | null): string | null {
  if (!posted || !posted.hasDiscountParts) return null
  if (entry.taxRateId) return posted.discountCodeByRateId.get(entry.taxRateId) ?? posted.lineCodeByRateId.get(entry.taxRateId) ?? null
  // The no-rate group was posted on the order default's code of THAT time: kept only while the order's default rate is still the one it was read from.
  if (currentDefaultRateId !== undefined && posted.discountRateId !== currentDefaultRateId) return null
  return posted.orderDefaultDiscountCode
}

/** The code the single header-rate discount line was posted on (an order with no per-rate parts), or null. With `currentDefaultRateId` it is kept only while that is still the default rate the record read it from. */
export function postedHeaderDiscountTaxType(posted: PostedInvoiceTaxCodes | null, currentDefaultRateId?: string | null): string | null {
  if (!posted || posted.hasDiscountParts) return null
  if (currentDefaultRateId !== undefined && posted.discountRateId !== currentDefaultRateId) return null
  return posted.headerDiscountCode
}

/** The code the shipping line was posted on, or null. With `currentDefaultRateId` it is kept only while that is still the default rate the record read it from (a WooCommerce zero-rated postage names its own rate, and an edit that changes the header rate moves it). */
export function postedShippingTaxType(posted: PostedInvoiceTaxCodes | null, currentDefaultRateId?: string | null): string | null {
  if (!posted) return null
  if (currentDefaultRateId !== undefined && posted.shippingRateId !== currentDefaultRateId) return null
  return posted.shippingCode
}

/** lineId -> the code that order line was posted on: every line whose rate the posted record states, and every fee and gift card it posted as No VAT. Any other line is absent (its code is derived as before). */
export function postedTaxTypeByLineId(
  lines: ReadonlyArray<PostedFeeOrderLine>,
  posted: PostedInvoiceTaxCodes | null,
): Map<string, string> {
  const out = new Map<string, string>([...postedNoVatFeeAccounts(lines, posted).keys()].map((id) => [id, NO_VAT]))
  for (const line of lines) {
    if (posted?.giftCardLineIds?.has(line.id)) { out.set(line.id, NO_VAT); continue }
    const code = postedLineTaxType(posted, line.taxRateId)
    if (code) out.set(line.id, code)
  }
  return out
}

/** The refusal for a refund (or an update) that touches a rate the posted record gives two different codes, or null. Refused rather than falling back to the rate's current code, which would be a guess. */
export function postedCodesAmbiguityRefusal(posted: PostedInvoiceTaxCodes | null, rateIds: Iterable<string | null | undefined>): string | null {
  if (!posted || posted.ambiguousRateIds.size === 0) return null
  for (const id of rateIds) {
    if (id && posted.ambiguousRateIds.has(id)) {
      return withLedgerCheck('The invoice was posted with two different tax codes for one VAT rate, so IMS cannot tell which code a credit note (or an update) of those lines must use, and nothing was created. Correct the invoice in the accounting system first, or record the credit note by hand.')
    }
  }
  return null
}

/**
 * The code each posted-invoice UPDATE line, shipping and discount is built on (owner ruling: a later remap only affects new invoices). A line whose rate the record names keeps the code that rate's lines were posted
 * on; a new rate, a line with no rate or an unreadable record takes the current code (`current`). Pure: the builder passes the code it derived from the rates now.
 */
export function updateLineTaxType(posted: PostedInvoiceTaxCodes | null, taxRateId: string | null | undefined, current: string | null | undefined): string | null | undefined {
  return postedLineTaxType(posted, taxRateId) ?? current
}
