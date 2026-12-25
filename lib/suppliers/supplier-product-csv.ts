/**
 * Supplier product costs CSV: the row rules, kept pure (no database, no session) so the importer and its tests share them.
 *
 * One row states the last known unit cost of one product from one supplier, in a stated currency. The importer
 * (`importSupplierProductsCsv`, app/actions/suppliers.ts) looks the supplier up by name and the product by SKU, both
 * case-insensitively and EXACTLY ONE match, and refuses the row otherwise: it never creates a supplier or a product.
 */
import { parseDecimal, type Dec } from '@/lib/first-load/money'

export const SUPPLIER_PRODUCTS_IMPORT_HEADERS = ['supplierName', 'sku', 'lastUnitCost', 'currency', 'supplierSku', 'leadTimeDays'] as const
export const SUPPLIER_PRODUCTS_REQUIRED_HEADERS = ['supplierName', 'sku', 'lastUnitCost', 'currency'] as const

/** SupplierProduct.lastUnitCost is Decimal(18, 6). */
export const SUPPLIER_PRODUCT_COST_LIMITS = { maxIntDigits: 12, maxDp: 6 } as const
export const SUPPLIER_PRODUCT_MAX_LEAD_TIME_DAYS = 3650
export const SUPPLIER_SKU_MAX_LENGTH = 120

export interface SupplierProductRowFacts {
  supplierName: string
  sku: string
  lastUnitCost: Dec
  currency: string
  /** null: the cell was blank (a blank never clears a stored value). */
  supplierSku: string | null
  leadTimeDays: number | null
}

export type SupplierProductRowResult = { ok: true; row: SupplierProductRowFacts } | { ok: false; reason: string }

export function parseSupplierProductRow(
  cells: Record<string, string>,
  /** Upper-cased codes of the ACTIVE rows of the currencies table. */
  activeCurrencies: ReadonlySet<string>,
  /** Upper-cased codes of every row of the currencies table (to tell "inactive" from "unknown"). */
  knownCurrencies: ReadonlySet<string>,
): SupplierProductRowResult {
  const supplierName = (cells.supplierName ?? '').trim()
  const sku = (cells.sku ?? '').trim()
  if (!supplierName) return { ok: false, reason: 'missing supplierName' }
  if (!sku) return { ok: false, reason: 'missing sku' }

  const cost = parseDecimal(cells.lastUnitCost ?? '', 'lastUnitCost', SUPPLIER_PRODUCT_COST_LIMITS)
  if (!cost.ok) return { ok: false, reason: cost.reason }

  const currency = (cells.currency ?? '').trim().toUpperCase()
  if (!currency) return { ok: false, reason: 'currency is blank (every row states its own currency; nothing is defaulted)' }
  if (!activeCurrencies.has(currency)) {
    return { ok: false, reason: knownCurrencies.has(currency) ? `currency "${currency}" is inactive in the currencies table` : `currency "${currency}" is not in the currencies table` }
  }

  const rawSupplierSku = (cells.supplierSku ?? '').trim()
  if (rawSupplierSku.length > SUPPLIER_SKU_MAX_LENGTH) return { ok: false, reason: `supplierSku is longer than ${SUPPLIER_SKU_MAX_LENGTH} characters` }

  const rawLead = (cells.leadTimeDays ?? '').trim()
  let leadTimeDays: number | null = null
  if (rawLead !== '') {
    if (!/^\d+$/.test(rawLead) || Number(rawLead) > SUPPLIER_PRODUCT_MAX_LEAD_TIME_DAYS) {
      return { ok: false, reason: `leadTimeDays "${rawLead}" must be a whole number of days from 0 to ${SUPPLIER_PRODUCT_MAX_LEAD_TIME_DAYS}` }
    }
    leadTimeDays = Number(rawLead)
  }

  return { ok: true, row: { supplierName, sku, lastUnitCost: cost.value, currency, supplierSku: rawSupplierSku || null, leadTimeDays } }
}
