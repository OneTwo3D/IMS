/**
 * WooCommerce → IMS field mapping helpers.
 */

import { isEnglishOrderLanguage, staffLineName } from '@/lib/domain/sales/line-wording'
import { cleanShopName } from '@/lib/products/shop-name'
import { recordAutoMergeAudit } from '@/lib/domain/crm/merge-service'
import { lockCrmIdentityShared } from '@/lib/domain/crm/identity-lock'
import { db } from '@/lib/db'
import { getFxRateToBase as getFxRateToBaseFromTable, isMissingFxRateError, MissingFxRateError } from '@/lib/currencies/fx-lookup'
import { AsyncLocalStorage } from 'node:async_hooks'
import { logActivity } from '@/lib/activity-log'
import { currencyMinorUnits, roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import type { Prisma, TaxCategory } from '@/app/generated/prisma/client'
import type { WcAddress, WcFullOrder, WcLineItem, WcCouponLine, WcFeeLine, WcMeta } from './types'
import { readWcLineCustomsUnitValue } from './duty-tax-mirror'
import { classifyWcCouponLines } from './coupon-classification'
import { knownWcTaxClassCategory } from './tax-class-category'
import { isPlaceholderEmail, isPlaceholderName } from './anonymisation'

function roundDecimalNumber(value: DecimalInput, precision: number): number {
  return roundQuantity(value, precision).toNumber()
}

// ---------------------------------------------------------------------------
// Address mapping
// ---------------------------------------------------------------------------

/** A WooCommerce address string, trimmed; anything that is not a string becomes ''. */
function wcText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function mapWcAddress(a: WcAddress) {
  return {
    // `line1` keeps its historical composite (street + company) because documents and the
    // order screens already render it. The fields below it are the SEPARATE parts the
    // warehouse push needs: the recipient's name, company, plain street line and contact
    // details. `address1` is always present (possibly '') on an address stored by this
    // mapper, which is how readers tell this shape from a legacy row that has only `line1`.
    firstName: wcText(a.first_name) || undefined,
    lastName: wcText(a.last_name) || undefined,
    company: wcText(a.company) || undefined,
    address1: wcText(a.address_1),
    phone: wcText(a.phone) || undefined,
    email: wcText(a.email) || undefined,
    line1: [a.address_1, a.company].filter(Boolean).join(', ') || undefined,
    line2: a.address_2 || undefined,
    city: a.city || undefined,
    county: a.state || undefined,
    postcode: a.postcode || undefined,
    country: a.country || undefined,
  }
}

// The EU/UK VAT plugins each store the customer-entered VAT number under their own
// order-meta key; check the common ones (mirrors the legacy plugin's _read_wc_vat).
const WC_VAT_META_KEYS = new Set([
  '_billing_vat', '_vat_number', 'billing_vat_number', '_billing_eu_vat_number',
  'vat_number', '_vat_id', '_billing_vat_number',
  // The exact key the shop's VAT plugin writes (its companions "VAT number validated" and "Valid VAT Number" are flags, not the number).
  'VAT Number',
])

function normaliseVat(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed || null
}

/**
 * Read a customer-entered VAT / IOSS number from a WC order: the common EU/UK VAT
 * plugin meta keys first, then billing-level fields some blocks-checkouts expose.
 * Returns a trimmed value or null. Sent on to the WMS for customs declarations.
 */
export function readWcCustomerVat(order: WcFullOrder): string | null {
  for (const meta of order.meta_data ?? []) {
    if (WC_VAT_META_KEYS.has(meta.key)) {
      const value = normaliseVat(meta.value)
      if (value) return value
    }
  }
  const billing = order.billing as Record<string, unknown> | undefined
  for (const key of ['vat_number', 'vat_id', 'company_vat']) {
    const value = normaliseVat(billing?.[key])
    if (value) return value
  }
  return null
}

// ---------------------------------------------------------------------------
// Customer mapping
// ---------------------------------------------------------------------------

export function mapWcCustomer(order: WcFullOrder) {
  const b = order.billing
  // WooCommerce's anonymisation placeholders ("[deleted]", deleted@site.invalid) are not identity: they are dropped here so they can
  // never become a customer's name or the email an existing customer is matched on (which would merge unrelated people). For ANY order.
  const text = (value: string | undefined | null): string => (!value || isPlaceholderName(value) ? '' : value)
  const email = b.email && !isPlaceholderEmail(b.email) ? b.email : null
  return {
    externalCustomerId: order.customer_id > 0 ? order.customer_id : null,
    firstName: text(b.first_name) || text(order.shipping.first_name),
    lastName: text(b.last_name) || text(order.shipping.last_name),
    email,
    phone: b.phone || order.shipping.phone || null,
    company: text(b.company) || text(order.shipping.company) || null,
  }
}

/**
 * Match, link or create the customer for a storefront order.
 *
 * `client` is the importer's ORDER-CREATE TRANSACTION: when given, every read and write here runs on it, so the customer row, the storefront
 * link and the order commit or roll back together (a failure after this step, or a lost create race, leaves no customer or link behind). In that
 * mode a matched customer found ERASED (it is locked FOR UPDATE and re-read here, and the lock is then held to the end of the transaction)
 * is RETURNED rather than replaced, so the importer's own erased-customer guard creates the order already erased and unlinked, as it does for
 * a customer erased at any other point in the import. Without `client` it behaves as before: an erased match is a returning customer and a
 * fresh one is created.
 */
export async function upsertCustomer(order: WcFullOrder, client?: Prisma.TransactionClient): Promise<string | null> {
  const cust = mapWcCustomer(order)
  if (!cust.firstName && !cust.lastName && !cust.email) return null
  const c = (client ?? db) as Prisma.TransactionClient

  // Try to find by WC customer ID first, then by email
  let existing = cust.externalCustomerId
    ? await c.customer.findFirst({
        where: {
          shoppingLinks: {
            some: {
              connector: 'woocommerce',
              externalCustomerId: String(cust.externalCustomerId),
            },
          },
        },
      })
    : null
  // CRM (owner decision Q5): the storefront customer id wins over the email, but ONLY through the link table above (WooCommerce customer id -> IMS customer). The id
  // stored on an order (sales_orders.external_customer_id) is NOT a match source: it is kept from the first delivery and an order moved between accounts in
  // WooCommerce keeps its customer, so "the oldest order carrying id N" can name another person. With no link the email decides, and the link is created below.
  if (!existing && cust.email) {
    // An anonymised row is never a match target (its email is already null; this keeps that true if a writer ever changes).
    // CRM (owner decision Q9): the email matches CASE-INSENSITIVELY and ignoring surrounding spaces ("Jane@x.com" is "jane@x.com"), as an EXACT comparison:
    // lower(btrim(email)) = lower(btrim($1)) (index customers_email_lower_btrim_idx). NOT Prisma's `equals` with mode 'insensitive': that compiles to ILIKE with the
    // value as an unescaped pattern, where `_` and `%` are wildcards ("j_smith@x.com" would match "j.smith@x.com") and a backslash can make the real row miss.
    // The +tag and Gmail-dot folds are NOT applied here: those customers stay separate rows and are joined into one person by the read-time cluster
    // (lib/domain/crm/cluster-resolver.ts), also when their storefront ids differ (owner decision 2026-11-19). Oldest first, so the same address always lands on the same row.
    const byEmail = await c.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "customers"
      WHERE "email" IS NOT NULL AND "gdprAnonymisedAt" IS NULL AND lower(btrim("email")) = lower(btrim(${cust.email}))
      ORDER BY "createdAt" ASC, "id" ASC LIMIT 1`
    if (byEmail[0]) existing = await c.customer.findUnique({ where: { id: byEmail[0].id } })
  }

  // A customer matched here can be ERASED at any moment, and a link written to an erased row would put the raw storefront customer
  // id back on it. So the one write that follows the lookup, the link, runs in a transaction that LOCKS the customer row (the lock
  // the erasure takes when it claims the row) and re-reads gdprAnonymisedAt immediately before the insert. An erased match
  // (found erased, or erased since the lookup) is treated as a RETURNING customer: its stale links are removed and a FRESH customer
  // is created below; the new identity belongs to a new record.
  if (existing) {
    const matchedId = existing.id
    const link = async (tx: Prisma.TransactionClient) => {
      const locked = await tx.$queryRaw<Array<{ gdprAnonymisedAt: Date | null }>>`SELECT "gdprAnonymisedAt" FROM "customers" WHERE "id" = ${matchedId} FOR UPDATE`
      if (locked[0]?.gdprAnonymisedAt) {
        await tx.shoppingCustomerLink.deleteMany({ where: { customerId: matchedId } })
        return 'erased' as const
      }
      if (cust.externalCustomerId) {
        const existingLink = await tx.shoppingCustomerLink.findFirst({
          where: { connector: 'woocommerce', customerId: matchedId },
          select: { id: true },
        })
        if (!existingLink) {
          await tx.shoppingCustomerLink.create({
            data: {
              connector: 'woocommerce',
              customerId: matchedId,
              externalCustomerId: String(cust.externalCustomerId),
            },
          })
        }
      }
      return 'live' as const
    }
    const outcome = client ? await link(client) : await db.$transaction(link)
    if (outcome === 'live') return matchedId
    // Inside the importer's transaction the erased match is handed back (see above); the importer erases the order on create.
    if (client) return matchedId
    // erased: fall through to a fresh customer
  }

  // Create new customer
  const create = async (tx: Prisma.TransactionClient): Promise<string> => {
    // CRM: the SHARED CRM identity lock (see lockCrmIdentityShared) serialises this creation with a person erasure's snapshot and completion check, so an alias of a
    // person being erased is either created before that check (and erased with the person) or after it. Taken before the pair locks of the audit below.
    await lockCrmIdentityShared(tx)
    const created = await tx.customer.create({
      data: {
        firstName: cust.firstName,
        lastName: cust.lastName,
        email: cust.email,
        phone: cust.phone,
        company: cust.company,
        billingAddress: mapWcAddress(order.billing),
        shippingAddress: mapWcAddress(order.shipping),
        ...(cust.externalCustomerId
          ? {
              shoppingLinks: {
                create: {
                  connector: 'woocommerce',
                  externalCustomerId: String(cust.externalCustomerId),
                },
              },
            }
          : {}),
      },
    })
    // CRM auto-merge audit: a new customer whose folded email already belongs to another customer (a +tag or Gmail-dot variant) is recorded as joined to it, in
    // this same transaction. Insert-only bookkeeping that decides nothing (the resolver joins them with or without the row). Only inside the importer's
    // transaction: the audit write must commit or roll back with the customer it describes.
    if (client && created.email) await recordAutoMergeAudit(tx, created.id)
    return created.id
  }
  return client ? create(client) : db.$transaction(create)
}

// ---------------------------------------------------------------------------
// Line item mapping
// ---------------------------------------------------------------------------

export type MappedLine = {
  productId: string | null
  sku: string
  /** The staff text: English. */
  description: string
  /** The customer's own wording where it differs from `description` (an order not in English, on a line linked to an IMS product). */
  customerDescription?: string | null
  /** The line's name exactly as the shop sent it, only where `description` differs from it (a record parked before names were cleaned carries it). */
  shopName?: string
  qty: number
  unitPriceForeign: number
  discountAmount: number
  discountStr: string | null
  taxForeign: number
  forceNoTax?: boolean
  /**
   * True on a goods line the storefront plugin marked as a multi-purpose voucher / gift card (`_o3d_is_voucher` = yes on every reading) that carries NO WooCommerce tax rate id and no tax.
   * A multi-purpose voucher is not a supply for VAT when it is issued (owner ruling: vouchers = No VAT), so such a line posts on the explicit no-tax code, never on the order default.
   */
  giftCardNoTax?: boolean
  /** readWcGiftCardFlag, for `SalesOrderLine.giftCard`; absent where the shop does not say. */
  giftCard?: boolean
  /**
   * WC's own tax rate id for this line (from `line_items[].taxes[0].id`).
   * Null when the WC payload doesn't include a per-line tax entry — in that
   * case the IMS resolver is used as a fallback.
   */
  externalTaxRateId: number | null
  externalLineItemId: number | null
  /** The WooCommerce fee_lines item id; set on fee lines only (`externalLineItemId` stays null on them: that null is what marks a fee line). */
  externalFeeItemId?: number | null
  /** Mirrored line meta `_wc_label_customs_unit_value` (see readWcLineCustomsUnitValue); null when absent. */
  wcCustomsUnitValue?: string | null
  taxCategoryFallback?: TaxCategory
  /**
   * Which wclc fee a fee line is, read from the line's own `_wclc_fee_kind` item meta (only when the `_wclc_fee`
   * marker is set). Mirrored, never derived: `duty_flat` is the EUR 3 per HS code "EU Import Duty", `uhf` the EUR 2
   * "EU Customs Fee", `duty_fee` the non-taxable over-EUR-150 "Import Duty" line. Null for any other line.
   * Informational on the mapped line: it changes no amount and no tax.
   */
  wclcFeeKind?: WclcFeeKind | null
  /** True on every line `mapWcFeeLines` produces (and on nothing else): scopes fee-only decisions such as the explicit no-tax accounting code. */
  isFeeLine?: boolean
}

export const WCLC_FEE_KINDS = ['duty_flat', 'uhf', 'duty_fee'] as const
export type WclcFeeKind = (typeof WCLC_FEE_KINDS)[number]

/** Truthiness of a WooCommerce meta value as the plugin writes it ('1', 1, true, 'yes'); anything else is not a marker. */
export function wcMetaFlag(value: unknown): boolean {
  if (value === true || value === 1) return true
  if (typeof value !== 'string') return false
  return ['1', 'true', 'yes'].includes(value.trim().toLowerCase())
}

/** The wclc fee kind of a fee line, or null when it is not a marked wclc fee (or names a kind this build does not know). */
export function readWclcFeeKind(feeLine: Pick<WcFeeLine, 'meta_data'>): WclcFeeKind | null {
  const meta = feeLine.meta_data ?? []
  const marker = meta.find((m) => m.key === '_wclc_fee')
  if (!marker || !wcMetaFlag(marker.value)) return null
  const kind = meta.find((m) => m.key === '_wclc_fee_kind')?.value
  return typeof kind === 'string' && (WCLC_FEE_KINDS as readonly string[]).includes(kind.trim()) ? (kind.trim() as WclcFeeKind) : null
}

export type WclcOrderComponents = {
  dutyComponent: string | null
  taxComponent: string | null
  /** Present only when above zero, as wclc writes it. */
  handlingComponent: string | null
}

function wclcComponentAmount(meta: WcMeta[], key: string): string | null {
  const entry = meta.find((m) => m.key === key)
  if (!entry) return null
  const raw = typeof entry.value === 'number' ? String(entry.value) : typeof entry.value === 'string' ? entry.value.trim() : ''
  // A plain non-negative decimal only; anything else (empty, junk, negative) is "not carried", never a guess.
  return /^\d+(\.\d+)?$/.test(raw) ? raw : null
}

/**
 * The order-level split wclc records when it charges duty: `_wclc_duty_component`, `_wclc_tax_component` (import VAT
 * only) and `_wclc_handling_component` (the Union handling fee NET inside the over-EUR-150 duty line). Mirrored as
 * reported. The handling component is absent unless it is above zero, so a stored zero is read as absent.
 */
export function readWclcOrderComponents(order: Pick<WcFullOrder, 'meta_data'>): WclcOrderComponents {
  const meta = order.meta_data ?? []
  const handling = wclcComponentAmount(meta, '_wclc_handling_component')
  return {
    dutyComponent: wclcComponentAmount(meta, '_wclc_duty_component'),
    taxComponent: wclcComponentAmount(meta, '_wclc_tax_component'),
    handlingComponent: handling !== null && parseFloat(handling) > 0 ? handling : null,
  }
}

function mapWcTaxClassToCategory(taxClass: string | null | undefined): TaxCategory {
  // An unknown class falls back to STANDARD on import (the table is shared with the R13 VAT set identity, which reports it instead).
  return knownWcTaxClassCategory(taxClass) ?? 'STANDARD'
}

/** Order+line keys already warned about in this process, so a re-import or update does not repeat the warning. */
const wcUnmatchedLineLogged = new Set<string>()

/** Lines left unbound because their SKU differs from several IMS SKUs only by case. */
const wcAmbiguousSkuLines = new WeakSet<object>()

/**
 * Warn that lines matched no IMS product and reserve no stock. Call ONLY once the order is actually
 * created (after the create transaction commits): a refused or guard-blocked import must not record the
 * dedupe key, or the warning for the real import is hidden. The key is recorded after the log write.
 */
export async function logWcUnmatchedLines(
  mapped: MappedLine[],
  order: { orderId: number | string; orderNumber?: string | null; salesOrderId?: string | null },
): Promise<void> {
  // A fee line (EU Import Duty, EU Customs Fee, any WooCommerce fee) is not goods and never has an IMS product.
  const unbound = mapped.filter((m) => m.productId === null && m.isFeeLine !== true && !wcUnmatchedLineLogged.has(`${order.orderId}:${m.externalLineItemId}`))
  if (unbound.length === 0) return
  const ambiguousSkus = [...new Set(unbound.filter((m) => wcAmbiguousSkuLines.has(m)).map((m) => m.sku))]
  try {
    await logActivity({
      entityType: 'SYNC',
      entityId: order.salesOrderId ?? null,
      tag: 'sync',
      action: 'wc_order_line_unmatched',
      level: 'WARNING',
      description: `WooCommerce order #${order.orderNumber || order.orderId}: ${unbound.length} line(s) matched no IMS product and will reserve no stock: ${unbound.map((m) => m.sku).join(', ')}`
        + (ambiguousSkus.length > 0 ? `. Ambiguous (differ only by case in IMS, not bound): ${ambiguousSkus.join(', ')}` : ''),
      metadata: { connector: 'woocommerce', orderId: String(order.orderId), skus: unbound.map((m) => m.sku), ambiguousSkus },
      resolveUser: false,
    })
    for (const m of unbound) {
      if (wcUnmatchedLineLogged.size >= 5000) wcUnmatchedLineLogged.clear()
      wcUnmatchedLineLogged.add(`${order.orderId}:${m.externalLineItemId}`)
    }
  } catch (e) {
    console.error('[woocommerce] failed to log unmatched order lines', e)
  }
}

/**
 * A line the storefront plugin marked as a voucher / gift card: it carries `_o3d_is_voucher` item meta and EVERY entry for the key reads as yes (the same flag the EU VAT regime reads,
 * eu-vat-facts.ts readGoodsLines). A missing, unreadable or disagreeing flag is not a gift card here.
 */
export function isWcVoucherLine(item: Pick<WcLineItem, 'meta_data'>): boolean {
  const entries = (item.meta_data ?? []).filter((entry) => entry.key === '_o3d_is_voucher')
  return entries.length > 0 && entries.every((entry) => wcMetaFlag(entry.value))
}

/**
 * WHETHER THE LINE SOLD A GIFT CARD, as the shop says it (`_o3d_is_voucher`), to store on the order line: true when every entry reads yes, false when every entry reads no, null when the flag is
 * missing, unreadable or disagrees. Not about tax: `giftCardNoTax` below decides the tax code and also asks for no tax.
 */
export function readWcGiftCardFlag(item: Pick<WcLineItem, 'meta_data'>): boolean | null {
  if (isWcVoucherLine(item)) return true
  const entries = (item.meta_data ?? []).filter((entry) => entry.key === '_o3d_is_voucher')
  const no = (value: unknown) => value === false || value === 0 || (typeof value === 'string' && ['no', '0', 'false'].includes(value.trim().toLowerCase()))
  return entries.length > 0 && entries.every((entry) => no(entry.value)) ? false : null
}

export async function mapWcLineItems(
  lineItems: WcLineItem[],
  _fxRate: number,
  /** The order's language (readShopOrderLanguage). Not English: a line linked to a product is named in English and keeps the shop's wording beside it. */
  language: string | null = null,
): Promise<MappedLine[]> {
  // Build the SKU→product lookup. WooCommerce SKUs are matched trimmed (product sync stores them
  // trimmed) and, failing an exact hit, case-insensitively. products_sku_key is a case-sensitive
  // unique index, so two IMS SKUs may differ only by case: a case-insensitive hit is bound ONLY when
  // it is the single candidate. With two or more the line is left unbound and flagged, never guessed.
  // A line with no SKU, or whose SKU names nothing in IMS, falls back to the WooCommerce id
  // (the variation id for a variation line, never its VARIABLE parent) held in Product.externalProductId.
  const trimmedSkus = lineItems.map((l) => (l.sku ?? '').trim())
  const skus = [...new Set(trimmedSkus.filter(Boolean))]
  const wcIds = [...new Set(lineItems.flatMap((l) => [l.variation_id, l.product_id])
    .filter((id): id is number => Number.isSafeInteger(id) && id > 0))]
  const or: Array<Record<string, unknown>> = [
    ...skus.map((sku) => ({ sku: { equals: sku, mode: 'insensitive' as const } })),
    ...(wcIds.length > 0 ? [{ externalProductId: { in: wcIds.map((id) => BigInt(id)) } }] : []),
  ]
  const inEnglish = isEnglishOrderLanguage(language)
  const products = or.length > 0
    ? await db.product.findMany({ where: { OR: or }, select: { id: true, sku: true, externalProductId: true, ...(inEnglish ? {} : { name: true, parent: { select: { name: true } } }) } })
    : []
  const exactSku = new Map<string, string>()
  const foldedSku = new Map<string, string[]>()
  const byWcId = new Map<string, string>()
  for (const p of products) {
    exactSku.set(p.sku, p.id)
    const key = p.sku.toUpperCase()
    foldedSku.set(key, [...(foldedSku.get(key) ?? []), p.id])
    if (p.externalProductId != null) byWcId.set(String(p.externalProductId), p.id)
  }
  const ambiguousItems = new Set<WcLineItem>()
  const resolveProductId = (item: WcLineItem): string | null => {
    const sku = (item.sku ?? '').trim()
    if (sku) {
      const exact = exactSku.get(sku)
      if (exact) return exact
      const folded = foldedSku.get(sku.toUpperCase()) ?? []
      if (folded.length === 1) return folded[0]
      if (folded.length > 1) { ambiguousItems.add(item); return null }
    }
    // A variation line binds ONLY to its variation. Its VARIABLE parent is not stockable, so
    // falling back to `product_id` would bind the line to a product that reserves nothing and whose
    // cost can never be traced; the line stays unbound and is flagged instead.
    const wcId = Number.isSafeInteger(item.variation_id) && item.variation_id > 0 ? item.variation_id : item.product_id
    if (Number.isSafeInteger(wcId) && wcId > 0) {
      const hit = byWcId.get(String(wcId))
      if (hit) return hit
    }
    return null
  }

  const mapped = lineItems.map((item) => {
    const subtotal = parseFloat(item.subtotal) || 0  // before discount
    const total = parseFloat(item.total) || 0        // after discount
    const qty = item.quantity
    const unitPrice = qty > 0 ? subtotal / qty : 0
    const lineDiscount = Math.max(0, subtotal - total)
    const tax = parseFloat(item.total_tax) || 0
    const externalTaxRateId = item.taxes?.[0]?.id ?? null
    const hasTaxRateId = typeof externalTaxRateId === 'number' && externalTaxRateId > 0

    const giftCard = readWcGiftCardFlag(item)
    const productId = resolveProductId(item)
    const shopWording = cleanShopName(item.name) || item.name
    const linked = inEnglish || productId === null ? undefined : products.find((p) => p.id === productId) as { name?: string; parent?: { name: string } | null } | undefined
    const staffWording = linked?.name ? staffLineName({ name: linked.name, parent: linked.parent }) : shopWording

    return {
      productId,
      sku: (item.sku ?? '').trim() || `wc-${item.product_id}`,
      description: staffWording,
      customerDescription: staffWording === shopWording ? null : shopWording,
      ...(item.name === staffWording ? {} : { shopName: item.name }),
      qty,
      unitPriceForeign: roundDecimalNumber(unitPrice, 6),
      discountAmount: roundDecimalNumber(lineDiscount, 4),
      discountStr: lineDiscount > 0 ? lineDiscount.toFixed(2) : null,
      taxForeign: roundDecimalNumber(tax, 4),
      externalTaxRateId: hasTaxRateId ? externalTaxRateId : null,
      externalLineItemId: item.id,
      ...(!hasTaxRateId && tax <= 0.000001 && isWcVoucherLine(item) ? { giftCardNoTax: true } : {}),
      ...(giftCard === null ? {} : { giftCard }),
      wcCustomsUnitValue: readWcLineCustomsUnitValue(item),
    }
  })

  lineItems.forEach((item, i) => { if (ambiguousItems.has(item)) wcAmbiguousSkuLines.add(mapped[i]) })
  return mapped
}

export function mapWcFeeLines(feeLines: WcFeeLine[]): MappedLine[] {
  const mapped: Array<MappedLine | null> = feeLines
    .map((feeLine) => {
      const total = parseFloat(feeLine.total) || 0
      const tax = parseFloat(feeLine.total_tax) || 0
      const externalTaxRateId = feeLine.taxes?.[0]?.id ?? null
      if (Math.abs(total) <= 0.000001 && Math.abs(tax) <= 0.000001) return null

      const description = cleanShopName(feeLine.name) || 'Fee'
      return {
        productId: null,
        sku: '',
        description,
        ...(feeLine.name && feeLine.name !== description ? { shopName: feeLine.name } : {}),
        qty: 1,
        unitPriceForeign: roundDecimalNumber(total, 6),
        discountAmount: 0,
        discountStr: null,
        taxForeign: roundDecimalNumber(tax, 4),
        forceNoTax: tax <= 0.000001 && !externalTaxRateId,
        externalTaxRateId: typeof externalTaxRateId === 'number' && externalTaxRateId > 0 ? externalTaxRateId : null,
        externalLineItemId: null,
        externalFeeItemId: typeof feeLine.id === 'number' && Number.isInteger(feeLine.id) && feeLine.id > 0 ? feeLine.id : null,
        taxCategoryFallback: mapWcTaxClassToCategory(feeLine.tax_class),
        wclcFeeKind: readWclcFeeKind(feeLine),
        isFeeLine: true,
      }
    })
  return mapped.filter((line): line is MappedLine => line !== null)
}

// ---------------------------------------------------------------------------
// Order-level discount (from WC coupon_lines)
// ---------------------------------------------------------------------------

export function mapWcOrderDiscount(couponLines: WcCouponLine[], orderMeta?: WcMeta[]): {
  discountStr: string | null
  discountAmount: number
} {
  if (!couponLines.length) return { discountStr: null, discountAmount: 0 }

  // GENUINE coupons only. Store credit (Smart Coupons `smart_coupon`) is a PAYMENT, not a discount, so it
  // is never part of the sum this returns; an unrecognised type stays in it (its money is carried only
  // while Woo put it on the lines, and `planWcOrderCoupons` refuses the order otherwise).
  const classified = classifyWcCouponLines(couponLines, orderMeta)
  return {
    discountStr: classified.codes,
    discountAmount: roundDecimalNumber(classified.genuineNet, 4),
  }
}

/**
 * Coupon money strictly below HALF ONE MINOR UNIT of the order currency is allocation rounding (Woo
 * splitting a coupon across lines), not a real order-level discount.
 *
 * o3d-5tf, two defects in the previous hard-coded `0.005`:
 *
 *   1. The constant assumed a 2-decimal currency. A WooCommerce store can run a 0-decimal currency
 *      (JPY, KRW) where 0.005 is a meaningless sliver, or a 3-decimal one (KWD, BHD) where it
 *      silently swallowed FIVE whole minor units of real customer discount.
 *   2. The comparison was `residual <= tolerance`, and the comment claimed a residual at the
 *      threshold "can never round up to a posted 0.01" — wrong at exactly the boundary, since
 *      ordinary HALF_UP money rounding turns 0.005 into a posted 0.01. Discarding it understated
 *      the discount by a posted minor unit. The comparison is now STRICT, so a residual that would
 *      round up to a posted minor unit is always retained.
 */
function couponAllocationTolerance(currency: string): Decimal {
  return toDecimal(10).pow(-currencyMinorUnits(currency)).div(2)
}

/**
 * Split a WooCommerce coupon total into the part already carried by the line items and the
 * residual that belongs in IMS's order-level `discountAmount` slot (o3d-y14).
 *
 * Woo allocates cart-coupon money INTO the lines: `line_items[].total` is already
 * `subtotal` minus that line's share of every coupon, and mapWcLineItems turns that difference
 * into a per-line `discountAmount`. IMS's ORDER-LEVEL slot means the opposite — a discount that
 * is NOT in the lines (a native order's `orderDiscountForeign`, which is deducted from the order
 * total). Populating both with the same coupon made every downstream consumer deduct it twice:
 * the Xero builder applies the per-line figure as a `DiscountRate` AND appends the order-level
 * figure as a negative line, so a £90 order posted as £80.
 *
 * Both inputs are net of tax on the same basis — Woo keeps `coupon_lines[].discount_tax` and
 * `line_items[].subtotal_tax`/`total_tax` separate from the amounts compared here.
 *
 * The residual is normally exactly zero. A non-zero one means a coupon shape we do not model, so
 * it is returned as `unallocated` for the caller to log rather than silently dropped — dropping
 * it would overstate the invoice by money the customer was never charged.
 */
export function resolveWcOrderLevelDiscount(input: {
  couponTotalForeign: DecimalInput
  lineDiscountTotalForeign: DecimalInput
  /** The ORDER currency, which sets the minor unit the tolerance is measured in (o3d-5tf). */
  currency: string
}): { orderLevelDiscount: number; unallocated: number } {
  const couponTotal = roundQuantity(input.couponTotalForeign, 4)
  const lineDiscountTotal = roundQuantity(input.lineDiscountTotalForeign, 4)
  const residual = roundQuantity(couponTotal.sub(lineDiscountTotal), 4)
  // Clamped at zero: per-line markdowns can legitimately exceed the coupon (a sale price plus a
  // coupon), and a negative order-level discount would post as a POSITIVE invoice line. STRICT `<`
  // so a residual at exactly half a minor unit — which HALF_UP rounding posts as a whole one — is
  // kept rather than discarded.
  if (residual.lt(couponAllocationTolerance(input.currency))) return { orderLevelDiscount: 0, unallocated: 0 }
  return { orderLevelDiscount: residual.toNumber(), unallocated: residual.toNumber() }
}

// ---------------------------------------------------------------------------
// Shipping mapping
// ---------------------------------------------------------------------------

/** Meta keys on a WooCommerce shipping line: the language-independent courier key and the label it was written for. */
export const WC_COURIER_KEY_META = '_o3d_courier_key'
export const WC_COURIER_LABEL_META = '_o3d_courier_label'

/**
 * The language-independent courier key of a WooCommerce shipping line (`calcurates:<rateId>` plus an optional
 * `(text)` suffix), or null when the line has none that can be trusted. WooCommerce REST v3 returns the
 * underscore-prefixed item meta in `shipping_lines[].meta_data`.
 *
 * The producer stores the line's label beside the key (`_o3d_courier_label`) and clears both when the line is
 * edited. The key is trusted ONLY when that stored label is a string equal to the line's CURRENT `method_title`
 * exactly (a missing title reads as ""). Where a meta key repeats, the last entry wins. The key must be a non-blank
 * string; it is trimmed and otherwise kept verbatim. Anything else reads as "no key".
 */
export function readWcShippingLineCourierKey(
  line: { meta_data?: unknown; method_title?: unknown } | null | undefined,
): string | null {
  const meta = line?.meta_data
  if (!Array.isArray(meta)) return null
  let key: unknown = null
  let snapshot: unknown = null
  for (const entry of meta) {
    if (!entry || typeof entry !== 'object') continue
    const { key: name, value } = entry as { key?: unknown; value?: unknown }
    if (name === WC_COURIER_KEY_META) key = value
    else if (name === WC_COURIER_LABEL_META) snapshot = value
  }
  if (typeof key !== 'string' || !key.trim()) return null
  const title = typeof line?.method_title === 'string' && line.method_title ? line.method_title : ''
  if (typeof snapshot !== 'string' || snapshot !== title) return null
  return key.trim()
}

export function mapWcShipping(order: WcFullOrder): {
  shippingService: string | null
  courierKey: string | null
  shippingMethodId: string | null
  shippingForeign: number
} {
  const totalShipping = parseFloat(order.shipping_total) || 0
  const methodTitle = order.shipping_lines[0]?.method_title ?? null

  return {
    shippingService: methodTitle,
    // First shipping line only, like the label above.
    courierKey: readWcShippingLineCourierKey(order.shipping_lines[0]),
    shippingMethodId: order.shipping_lines[0]?.method_id || null,
    shippingForeign: roundDecimalNumber(totalShipping, 4),
  }
}

// ---------------------------------------------------------------------------
// Tax mapping
// ---------------------------------------------------------------------------

type ResolvedTaxRate = {
  taxRateId: string | null
  taxRateName: string | null
  taxRateValue: number
  accountingTaxType: string | null
  // Carry the IMS rate's reverse-charge flag so the accounting payload can swap
  // mapped reverse-charge lines to the RC tax code (audit-H1b) — a mapped WC
  // rate pointing at an RC IMS TaxRate must post on the reverse-charge boxes,
  // not the standard code, exactly as the resolver-derived path does.
  reverseCharge: boolean
  /** The IMS rate's `active` flag. A mapping to an INACTIVE rate still resolves (`source: 'mapped'`); the importer refuses it where it moved money. */
  active: boolean
  source: 'mapped' | 'default'
}

/**
 * The order's tax rate when the line does not name one we can resolve.
 *
 * TWO CALLERS, AND THEY MEAN OPPOSITE THINGS (o3d-6ec) — which is why this used to fail
 * silently: it could not tell them apart, so the honest case and the dangerous one produced
 * the same wordless answer.
 *
 *   - `unmappedWcRateId === null`: the order names NO tax rate. WooCommerce is the authority
 *     on that, so there is no tax and 0% is simply CORRECT. Nothing to report.
 *   - `unmappedWcRateId` set: WooCommerce charged tax at a rate we cannot map. We do not know
 *     the tax. Whatever we return is a SUBSTITUTION, and it must say so out loud.
 *
 * Compare getFxRateToGbp below, which faces the identical question — "we cannot resolve a
 * rate WooCommerce actually applied" — and answers it by logging ERROR and throwing, parking
 * the order rather than guessing. Tax silently guessing 0% was never a considered decision;
 * it was the absence of one.
 *
 * This still substitutes rather than throwing, deliberately: parking orders is a change to
 * live intake, and o3d-6ec records that the choice between substituting and refusing needs a
 * finance opinion (an order whose VAT we cannot account for may be worth rejecting outright).
 * Making it LOUD is the part that needs no opinion — a wrong number nobody can see is strictly
 * worse than a wrong number on the exceptions dashboard.
 */
/**
 * SIDE-EFFECT-FREE TAX RESOLUTION, for the EU VAT shadow report only. Inside `collectingUnmappedWcRates` a WooCommerce rate id with no mapping is NOT logged to the activity log: it is recorded in the
 * collector and the caller decides (the shadow build refuses the order as `unmapped_tax_rate`, never falling back silently). Outside it, nothing changes: the substitution is still logged loudly.
 */
const unmappedRateCollector = new AsyncLocalStorage<{ unmapped: Set<number> }>()

export async function collectingUnmappedWcRates<T>(fn: () => Promise<T>): Promise<{ result: T; unmapped: number[] }> {
  const collector = { unmapped: new Set<number>() }
  const result = await unmappedRateCollector.run(collector, fn)
  return { result, unmapped: [...collector.unmapped].sort((a, b) => a - b) }
}

async function fallbackDefaultTaxRate(unmappedWcRateId: number | null = null): Promise<ResolvedTaxRate> {
  const collector = unmappedRateCollector.getStore()
  if (collector && unmappedWcRateId !== null) collector.unmapped.add(unmappedWcRateId)
  const defaultRate = await db.taxRate.findFirst({
    where: { isDefault: true, active: true },
    select: { id: true, name: true, rate: true, accountingTaxType: true, reverseCharge: true },
  })

  if (defaultRate) {
    if (unmappedWcRateId !== null && !collector) {
      await logActivity({
        entityType: 'SYNC',
        action: 'wc_tax_rate_unmapped',
        tag: 'sync',
        level: 'WARNING',
        description:
          `WooCommerce tax rate ${unmappedWcRateId} is not mapped to an IMS tax rate; substituted the ` +
          `default "${defaultRate.name}" (${Number(defaultRate.rate) * 100}%). If WooCommerce charged a ` +
          `different rate, this order's VAT is wrong. Map it in the WooCommerce connector's tax settings.`,
        metadata: {
          externalTaxRateId: unmappedWcRateId,
          substitutedTaxRate: defaultRate.name,
          substitutedRate: Number(defaultRate.rate),
        },
        resolveUser: false,
      })
    }
    return {
      taxRateId: defaultRate.id,
      taxRateName: defaultRate.name,
      taxRateValue: Number(defaultRate.rate),
      accountingTaxType: defaultRate.accountingTaxType,
      reverseCharge: defaultRate.reverseCharge,
      active: true,
      source: 'default',
    }
  }

  // No usable default. Returning 0% here is the worst answer available — plausible, and wrong
  // whenever WooCommerce actually charged tax. ERROR (not WARNING) when a real rate went
  // unmapped, because the order carries VAT we have just recorded as zero.
  if (unmappedWcRateId !== null && !collector) {
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_tax_rate_unresolvable',
      tag: 'sync',
      level: 'ERROR',
      description:
        `WooCommerce tax rate ${unmappedWcRateId} is not mapped AND no tax rate is both default and ` +
        `active, so this line was recorded at 0% VAT with no tax type — it will post to the ledger ` +
        `with no TaxType. Map the rate, and set a default onto a live rate.`,
      metadata: { externalTaxRateId: unmappedWcRateId },
      resolveUser: false,
    })
  }

  return { taxRateId: null, taxRateName: null, taxRateValue: 0, accountingTaxType: null, reverseCharge: false, active: true, source: 'default' }
}

/** The IMS rate a WooCommerce rate id is mapped to, or null. A read only: no default is substituted and nothing is logged. */
export async function findMappedWcTaxRate(wcRateId: number): Promise<ResolvedTaxRate | null> {
  const mapping = await db.shoppingTaxRateMapping.findUnique({
    where: {
      connector_externalTaxRateId: {
        connector: 'woocommerce',
        externalTaxRateId: String(wcRateId),
      },
    },
    include: { taxRate: { select: { id: true, name: true, rate: true, accountingTaxType: true, reverseCharge: true, active: true } } },
  })
  if (!mapping) return null
  return {
    taxRateId: mapping.taxRate.id,
    taxRateName: mapping.taxRate.name,
    taxRateValue: Number(mapping.taxRate.rate),
    accountingTaxType: mapping.taxRate.accountingTaxType,
    reverseCharge: mapping.taxRate.reverseCharge,
    active: mapping.taxRate.active,
    source: 'mapped',
  }
}

export async function resolveWcTaxRateById(wcRateId: number | null | undefined): Promise<ResolvedTaxRate> {
  if (!wcRateId || !Number.isFinite(wcRateId) || wcRateId <= 0) {
    return fallbackDefaultTaxRate()
  }
  // Pass the id: WooCommerce named a rate and we could not resolve it, which is the case that
  // must be reported. Calling this bare — as it used to — is what made the substitution silent.
  return (await findMappedWcTaxRate(wcRateId)) ?? fallbackDefaultTaxRate(wcRateId)
}

// ---------------------------------------------------------------------------
// Tracking extraction from WC order meta
// ---------------------------------------------------------------------------

export function extractWcTracking(order: WcFullOrder): { carrier: string; trackingNumber: string }[] {
  const trackingMeta = order.meta_data.find((m) => m.key === '_wc_shipment_tracking_items')
  if (!trackingMeta?.value || !Array.isArray(trackingMeta.value)) return []

  return (trackingMeta.value as { tracking_provider?: string; custom_tracking_provider?: string; tracking_number?: string }[])
    .filter((t) => t.tracking_number)
    .map((t) => ({
      carrier: t.tracking_provider || t.custom_tracking_provider || '',
      trackingNumber: t.tracking_number!,
    }))
}

// ---------------------------------------------------------------------------
// FX rate lookup
// ---------------------------------------------------------------------------

// The error class and its predicate live with the one central lookup (lib/currencies/fx-lookup.ts); re-exported so the
// connector's importers and `instanceof` checks keep working against a single class.
export { MissingFxRateError, isMissingFxRateError }

/**
 * The base-currency rate for a WooCommerce order: 1 base = X foreign, so `base = foreign / rate`.
 *
 * `asOf` is REQUIRED: the order's own date for an import, `new Date()` where "now" is meant. (It used to be optional,
 * and an omitted one meant "the latest row ever", which is no bound at all.) The base currency is the organisation's,
 * not a literal GBP. Never silently falls back to 1:1 for a foreign currency; that corrupts revenue, COGS, and
 * accounting sync downstream. A missing rate is logged and refuses with MissingFxRateError, as it always did.
 */
export async function getFxRateToBase(currency: string, asOf: Date): Promise<number> {
  const normalizedCurrency = currency.trim().toUpperCase()
  try {
    const rate = await getFxRateToBaseFromTable(db, { currency: normalizedCurrency, asOf })
    return rate.rate.toNumber()
  } catch (error) {
    if (!isMissingFxRateError(error)) throw error
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_fx_missing',
      tag: 'sync',
      level: 'ERROR',
      description: error.message,
      metadata: { currency: normalizedCurrency, asOf: error.asOf?.toISOString() ?? null, reason: error.reason },
      resolveUser: false,
    })
    throw error
  }
}

/** The historic name; the lookup is no longer GBP-specific. */
export const getFxRateToGbp = getFxRateToBase
